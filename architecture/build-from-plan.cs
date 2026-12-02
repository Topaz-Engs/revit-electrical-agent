// send_code_to_revit body, transactionMode "none".
// parameters[0] = plan .json (see architecture/README.md), parameters[1] = output .rvt (overwritten)
// Builds a new project in the background from the plan: levels, plan views, grids, exterior and interior walls,
// floors, doors, windows, rooms (name, number, apartment in Department) and furniture. The active document is
// not touched. Every step that could not be done is listed in the returned "skipped" and in <output>.log.
var plan = Newtonsoft.Json.Linq.JObject.Parse(System.IO.File.ReadAllText((string)parameters[0], System.Text.Encoding.UTF8));
var outPath = (string)parameters[1];
var app = document.Application;
var skipped = new List<string>();
var counts = new Dictionary<string, int>();
Action<string> count = k => counts[k] = counts.TryGetValue(k, out var n) ? n + 1 : 1;
Func<Newtonsoft.Json.Linq.JToken, double> mm = v => (double)v / 304.8;

// Warnings (overlapping walls, room not enclosed...) are recorded, not shown: nobody is there to click them.
EventHandler<Autodesk.Revit.DB.Events.FailuresProcessingEventArgs> onFail = (s, e) =>
{
    var fa = e.GetFailuresAccessor();
    foreach (var f in fa.GetFailureMessages())
        if (f.GetSeverity() == FailureSeverity.Warning) { skipped.Add("warning: " + f.GetDescriptionText()); fa.DeleteWarning(f); }
};
app.FailuresProcessing += onFail;
var doc = app.NewProjectDocument((string)plan["template"]);
try
{
    // ---- families: load every .rfa the catalog names from familiesDir
    var famDir = (string)plan["familiesDir"];
    using (var t = new Transaction(doc, "Load families"))
    {
        t.Start();
        foreach (var fam in ((Newtonsoft.Json.Linq.JObject)plan["catalog"]).Properties().Where(p => p.Value is Newtonsoft.Json.Linq.JObject).Select(p => (string)p.Value["family"]).Distinct())
        {
            var path = System.IO.Path.Combine(famDir, fam + ".rfa");
            if (new FilteredElementCollector(doc).OfClass(typeof(Family)).Any(f => f.Name == fam)) continue;   // already in the template
            if (System.IO.File.Exists(path) && doc.LoadFamily(path)) count("families");
            else skipped.Add("family not in template and no file: " + path);
        }
        t.Commit();
    }
    var symbols = new FilteredElementCollector(doc).OfClass(typeof(FamilySymbol)).Cast<FamilySymbol>().ToList();
    Func<string, FamilySymbol> symbolFor = key =>
    {
        var c = plan["catalog"][key];
        if (c == null) return null;
        var s = symbols.FirstOrDefault(x => x.FamilyName == (string)c["family"] && x.Name == (string)c["type"])
             ?? symbols.FirstOrDefault(x => x.FamilyName == (string)c["family"]);
        return s;
    };

    // ---- levels (reuse the template's, add the rest) and plan views
    var levels = new List<Level>();
    using (var t = new Transaction(doc, "Levels"))
    {
        t.Start();
        var existing = new FilteredElementCollector(doc).OfClass(typeof(Level)).Cast<Level>().OrderBy(l => l.Elevation).ToList();
        var planVft = new FilteredElementCollector(doc).OfClass(typeof(ViewFamilyType)).Cast<ViewFamilyType>().First(v => v.ViewFamily == ViewFamily.FloorPlan);
        var levelsJ = (Newtonsoft.Json.Linq.JArray)plan["levels"];
        for (int i = 0; i < levelsJ.Count; i++)
        {
            var lj = levelsJ[i];
            var lv = i < existing.Count ? existing[i] : Level.Create(doc, mm(lj["elevation"]));
            lv.Elevation = mm(lj["elevation"]);
            lv.Name = (string)lj["name"];
            if (i >= existing.Count) ViewPlan.Create(doc, planVft.Id, lv.Id);
            levels.Add(lv);
        }
        for (int i = levelsJ.Count; i < existing.Count; i++) doc.Delete(existing[i].Id);
        foreach (var g in plan["grids"] ?? new Newtonsoft.Json.Linq.JArray())
        {
            var grid = Grid.Create(doc, Line.CreateBound(new XYZ(mm(g["a"][0]), mm(g["a"][1]), 0), new XYZ(mm(g["b"][0]), mm(g["b"][1]), 0)));
            grid.Name = (string)g["name"];
            count("grids");
        }
        t.Commit();
    }
    // Plan views are named after their level.
    using (var t = new Transaction(doc, "View names"))
    {
        t.Start();
        foreach (var v in new FilteredElementCollector(doc).OfClass(typeof(ViewPlan)).Cast<ViewPlan>().Where(v => !v.IsTemplate && v.GenLevel != null))
            try { v.Name = v.GenLevel.Name + (v.ViewType == ViewType.CeilingPlan ? " - תקרה" : ""); } catch { }
        t.Commit();
    }

    // ---- wall types by thickness, floor type
    var wallTypes = new FilteredElementCollector(doc).OfClass(typeof(WallType)).Cast<WallType>().Where(w => w.Kind == WallKind.Basic).ToList();
    Func<double, WallType> wallTypeFor = thick => wallTypes.OrderBy(w => Math.Abs(w.Width - mm(thick))).First();
    var floorType = new FilteredElementCollector(doc).OfClass(typeof(FloorType)).Cast<FloorType>().First(f => !f.IsFoundationSlab);

    // ---- plan geometry: shared items + unit types placed by origin and mirror
    var items = new List<(string kind, Newtonsoft.Json.Linq.JToken j, Func<double, double, XYZ> P, Func<double, double> Rot, string unit)>();
    Func<double, double, XYZ> identity = (x, y) => new XYZ(x, y, 0);
    foreach (var kind in new[] { "walls", "openings", "rooms", "furniture" })
        foreach (var j in plan["shared"]?[kind] ?? new Newtonsoft.Json.Linq.JArray()) items.Add((kind, j, identity, a => a, (string)j["unit"]));
    foreach (var u in plan["units"] ?? new Newtonsoft.Json.Linq.JArray())
    {
        double ox = mm(u["origin"][0]), oy = mm(u["origin"][1]);
        double sx = (bool?)u["mirrorX"] == true ? -1 : 1, sy = (bool?)u["mirrorY"] == true ? -1 : 1;
        Func<double, double, XYZ> P = (x, y) => new XYZ(ox + sx * x, oy + sy * y, 0);
        // A direction (cos a, sin a) mirrored becomes (sx cos a, sy sin a).
        Func<double, double> Rot = a => Math.Atan2(sy * Math.Sin(a), sx * Math.Cos(a));
        var ut = plan["unitTypes"][(string)u["type"]];
        foreach (var kind in new[] { "walls", "openings", "rooms", "furniture" })
            foreach (var j in ut[kind] ?? new Newtonsoft.Json.Linq.JArray()) items.Add((kind, j, P, Rot, (string)u["name"]));
    }
    Func<Newtonsoft.Json.Linq.JToken, Func<double, double, XYZ>, XYZ> pt = (a, P) => P(mm(a[0]), mm(a[1]));

    var floorNames = plan["floors"].Select(f => (string)f).ToList();
    for (int fi = 0; fi < floorNames.Count; fi++)
    {
        var level = levels.First(l => l.Name == floorNames[fi]);
        var above = levels.Where(l => l.Elevation > level.Elevation + 1e-6).OrderBy(l => l.Elevation).FirstOrDefault();
        double height = above != null ? above.Elevation - level.Elevation : mm(plan["floorHeight"] ?? 3000);
        string floorTag = ((string)plan["levels"][levels.IndexOf(level)]["tag"]) ?? fi.ToString();
        var walls = new List<Wall>();
        using (var t = new Transaction(doc, "Floor " + level.Name))
        {
            t.Start();
            // exterior walls along the outline, then floor slab
            var outline = plan["outline"].Select(a => pt(a, identity)).ToList();
            var loop = new CurveLoop();
            for (int i = 0; i < outline.Count; i++)
            {
                var a = outline[i] + new XYZ(0, 0, level.Elevation);
                var b = outline[(i + 1) % outline.Count] + new XYZ(0, 0, level.Elevation);
                loop.Append(Line.CreateBound(a, b));
                var w = Wall.Create(doc, Line.CreateBound(new XYZ(a.X, a.Y, 0), new XYZ(b.X, b.Y, 0)), wallTypeFor((double)(plan["exteriorWall"] ?? 250)).Id, level.Id, height, 0, false, false);
                walls.Add(w); count("walls");
            }
            Floor.Create(doc, new List<CurveLoop> { loop }, floorType.Id, level.Id); count("floors");
            foreach (var it in items.Where(i => i.kind == "walls"))
            {
                var a = pt(it.j["a"], it.P); var b = pt(it.j["b"], it.P);
                var w = Wall.Create(doc, Line.CreateBound(a, b), wallTypeFor((double)(it.j["thickness"] ?? plan["interiorWall"] ?? 100)).Id, level.Id, height, 0, false, false);
                walls.Add(w); count("walls");
            }
            t.Commit();
        }
        using (var t = new Transaction(doc, "Openings " + level.Name))
        {
            t.Start();
            foreach (var it in items.Where(i => i.kind == "openings"))
            {
                var p = pt(it.j["at"], it.P) + new XYZ(0, 0, level.Elevation);   // wall curves sit at their level's height
                var host = walls.OrderBy(w => ((LocationCurve)w.Location).Curve.Distance(p)).First();
                if (((LocationCurve)host.Location).Curve.Distance(p) > mm(50)) { skipped.Add($"{level.Name}: no wall at opening {it.j}"); continue; }
                var sym = symbolFor((string)it.j["type"]);
                if (sym == null) { skipped.Add("no family for " + it.j["type"]); continue; }
                if (!sym.IsActive) sym.Activate();
                try
                {
                    var inst = doc.Create.NewFamilyInstance(p, sym, host, level, Autodesk.Revit.DB.Structure.StructuralType.NonStructural);
                    if (it.j["sill"] != null) inst.get_Parameter(BuiltInParameter.INSTANCE_SILL_HEIGHT_PARAM)?.Set(mm(it.j["sill"]));
                    count(sym.Category.Id.Value == (long)BuiltInCategory.OST_Windows ? "windows" : "doors");
                }
                catch (Exception ex) { skipped.Add($"{it.j["type"]}: {ex.Message}"); }
            }
            t.Commit();
        }
        using (var t = new Transaction(doc, "Rooms " + level.Name))
        {
            t.Start();
            doc.Regenerate();
            int n = 0;
            foreach (var it in items.Where(i => i.kind == "rooms"))
            {
                var p = pt(it.j["at"], it.P);
                var room = doc.Create.NewRoom(level, new UV(p.X, p.Y));
                room.Name = (string)it.j["name"];
                room.Number = it.unit != null ? $"{floorTag}{it.unit}-{++n:00}" : $"{floorTag}-{++n:00}";
                if (it.unit != null) room.get_Parameter(BuiltInParameter.ROOM_DEPARTMENT)?.Set($"דירה {floorTag}{it.unit}");
                count("rooms");
            }
            t.Commit();
        }
        using (var t = new Transaction(doc, "Furniture " + level.Name))
        {
            t.Start();
            foreach (var it in items.Where(i => i.kind == "furniture"))
            {
                var sym = symbolFor((string)it.j["type"]);
                if (sym == null) { skipped.Add("no family for " + it.j["type"]); continue; }
                if (!sym.IsActive) sym.Activate();
                var p = pt(it.j["at"], it.P);
                FamilyInstance inst;
                try { inst = doc.Create.NewFamilyInstance(p + new XYZ(0, 0, level.Elevation), sym, level, Autodesk.Revit.DB.Structure.StructuralType.NonStructural); }
                catch (Exception ex) { skipped.Add($"{it.j["type"]} ({sym.FamilyName}): {ex.Message}"); continue; }
                // "facing" = where the item's front looks in the plan (degrees, 0 = +X); "facing0" = where the family's front
                // looks unrotated (most furniture: -90, toward the bottom of the plan). Mirroring applies to the facing.
                double facing = ((double?)it.j["facing"] ?? -90) * Math.PI / 180;
                double facing0 = ((double?)plan["catalog"][(string)it.j["type"]]["facing0"] ?? -90) * Math.PI / 180;
                double rot = it.Rot(facing) - facing0;
                if (Math.Abs(rot) > 1e-9)
                    ElementTransformUtils.RotateElement(doc, inst.Id, Line.CreateBound(p + new XYZ(0, 0, level.Elevation), p + new XYZ(0, 0, level.Elevation + 1)), rot);
                count("furniture");
            }
            t.Commit();
        }
    }
    // Slab only (roof): the outline as a floor on each named level.
    using (var t = new Transaction(doc, "Roof slabs"))
    {
        t.Start();
        foreach (var name in (plan["slabOnly"] ?? new Newtonsoft.Json.Linq.JArray()).Select(x => (string)x))
        {
            var level = levels.First(l => l.Name == name);
            var o = plan["outline"].Select(a => new XYZ(mm(a[0]), mm(a[1]), level.Elevation)).ToList();
            var loop = new CurveLoop();
            for (int i = 0; i < o.Count; i++) loop.Append(Line.CreateBound(o[i], o[(i + 1) % o.Count]));
            Floor.Create(doc, new List<CurveLoop> { loop }, floorType.Id, level.Id); count("floors");
        }
        t.Commit();
    }
    var save = new SaveAsOptions { OverwriteExistingFile = true };
    doc.SaveAs(outPath, save);
}
finally
{
    doc.Close(false);
    app.FailuresProcessing -= onFail;
}
var report = new { output = outPath, counts, skipped = skipped.Distinct().ToList() };
System.IO.File.WriteAllText(System.IO.Path.ChangeExtension(outPath, ".log"), Newtonsoft.Json.JsonConvert.SerializeObject(report, Newtonsoft.Json.Formatting.Indented), new System.Text.UTF8Encoding(false));
return report;

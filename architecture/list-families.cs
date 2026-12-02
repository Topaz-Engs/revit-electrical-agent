// send_code_to_revit body, transactionMode "none".
// parameters[0] = source .rvt (opened in the background, read-only, closed without saving)
// parameters[1] = output .json: { category: { family: [types] } }
// Lists the families a building plan can use (furniture, casework, plumbing, doors, windows) so the
// plan's "catalog" can name real family/type pairs.
var src = (string)parameters[0];
var outPath = (string)parameters[1];
var app = document.Application;
var cats = new[] {
    BuiltInCategory.OST_Furniture, BuiltInCategory.OST_Casework, BuiltInCategory.OST_PlumbingFixtures,
    BuiltInCategory.OST_SpecialityEquipment, BuiltInCategory.OST_Doors, BuiltInCategory.OST_Windows,
    BuiltInCategory.OST_FurnitureSystems
};
// The source may already be the open document: Revit cannot open the same file twice.
bool own = !string.Equals(document.PathName, src, StringComparison.OrdinalIgnoreCase);
Document srcDoc = document;
if (own)
{
    var opts = new OpenOptions();
    if (BasicFileInfo.Extract(src).IsWorkshared) opts.DetachFromCentralOption = DetachFromCentralOption.DetachAndDiscardWorksets;
    srcDoc = app.OpenDocumentFile(ModelPathUtils.ConvertUserVisiblePathToModelPath(src), opts);
}
var result = new Dictionary<string, Dictionary<string, List<string>>>();
try
{
    foreach (var c in cats)
    {
        var byFamily = new FilteredElementCollector(srcDoc).OfCategory(c).OfClass(typeof(FamilySymbol))
            .Cast<FamilySymbol>()
            .GroupBy(s => s.FamilyName)
            .OrderBy(g => g.Key)
            .ToDictionary(g => g.Key, g => g.Select(s => s.Name).OrderBy(n => n).ToList());
        result[c.ToString()] = byFamily;
    }
}
finally { if (own) srcDoc.Close(false); }
System.IO.File.WriteAllText(outPath, Newtonsoft.Json.JsonConvert.SerializeObject(result, Newtonsoft.Json.Formatting.Indented), new System.Text.UTF8Encoding(false));
return result.ToDictionary(kv => kv.Key, kv => kv.Value.Count);

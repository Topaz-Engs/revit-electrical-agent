// send_code_to_revit body, transactionMode "none".
// parameters[0] = source .rvt (opened in the background, closed without saving)
// parameters[1] = folder for the .rfa files
// parameters[2..] = family names to save as <folder>\<family>.rfa
// One-time step: lifts the furniture/fixture families the test-building plan needs out of a sample model,
// so rebuilding the model needs only the template and this folder.
var src = (string)parameters[0];
var dir = (string)parameters[1];
System.IO.Directory.CreateDirectory(dir);
var app = document.Application;
// The source may already be the open document: Revit cannot open the same file twice.
bool own = !string.Equals(document.PathName, src, StringComparison.OrdinalIgnoreCase);
Document srcDoc = document;
if (own)
{
    var opts = new OpenOptions();
    if (BasicFileInfo.Extract(src).IsWorkshared) opts.DetachFromCentralOption = DetachFromCentralOption.DetachAndDiscardWorksets;
    srcDoc = app.OpenDocumentFile(ModelPathUtils.ConvertUserVisiblePathToModelPath(src), opts);
}
var saved = new List<string>();
var missing = new List<string>();
try
{
    var families = new FilteredElementCollector(srcDoc).OfClass(typeof(Family)).Cast<Family>().ToList();
    foreach (var name in parameters.Skip(2).Cast<string>())
    {
        var fam = families.FirstOrDefault(f => f.Name == name);
        if (fam == null || !fam.IsEditable) { missing.Add(name); continue; }
        var famDoc = srcDoc.EditFamily(fam);
        try { famDoc.SaveAs(System.IO.Path.Combine(dir, name + ".rfa"), new SaveAsOptions { OverwriteExistingFile = true }); saved.Add(name); }
        finally { famDoc.Close(false); }
    }
}
finally { if (own) srcDoc.Close(false); }
return new { saved, missing };

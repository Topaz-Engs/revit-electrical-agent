using System.IO;
using Autodesk.Revit.DB;
using RevitMCPCommandSet.Models.Common;
using RevitMCPCommandSet.Models.Documentation;
using RevitMCPCommandSet.Services.Electrical;
using RevitMCPCommandSet.Utils;

namespace RevitMCPCommandSet.Services.Documentation
{
    /// <summary>
    /// One PNG of one view, so Claude can look at the result: the active view of the open document (project or
    /// family editor), or a family file opened in the background and closed without saving.
    /// The open document is never changed; a look (visual style, orientation) is applied to a background family only.
    /// </summary>
    public class CaptureViewEventHandler : ElectricalHandlerBase<CaptureViewRequest, CaptureViewResult>
    {
        public override string GetName() => "capture_view";

        protected override AIResult<CaptureViewResult> Run()
        {
            var req = Input ?? new CaptureViewRequest();
            Document doc = Doc;
            bool background = false;
            if (!string.IsNullOrWhiteSpace(req.FamilyPath))
            {
                if (!File.Exists(req.FamilyPath)) return Fail($"{req.FamilyPath} does not exist.");
                doc = UiApp.Application.Documents.Cast<Document>()
                    .FirstOrDefault(d => DocumentationUtils.SameText(d.PathName, req.FamilyPath));
                if (doc == null)
                {
                    doc = UiApp.Application.OpenDocumentFile(req.FamilyPath);
                    background = true;
                }
            }

            try
            {
                View active = doc.Equals(Doc) ? UiApp.ActiveUIDocument.ActiveView : null;
                var views = new FilteredElementCollector(doc).OfClass(typeof(View)).Cast<View>()
                    .Where(v => !v.IsTemplate && v.CanBePrinted).ToList();
                string want = (req.View ?? "").Trim();
                View view;
                if (want == "" || want.Equals("active", StringComparison.OrdinalIgnoreCase))
                    view = active ?? views.OfType<View3D>().FirstOrDefault(v => !v.IsPerspective);
                else if (want.Equals("3d", StringComparison.OrdinalIgnoreCase))
                    view = views.OfType<View3D>().FirstOrDefault(v => !v.IsPerspective);
                else
                    view = views.FirstOrDefault(v => DocumentationUtils.SameText(v.Name, want));
                if (view == null)
                    return Fail($"No view '{req.View}' in {doc.Title}. Views: {string.Join(", ", views.Select(v => v.Name).Take(40))}");

                bool wantsLook = !string.IsNullOrWhiteSpace(req.VisualStyle) || !string.IsNullOrWhiteSpace(req.Orientation);
                if (background) ApplyLook(doc, view, req);
                else if (wantsLook) Warnings.Add("visualStyle and orientation are applied with familyPath only; the open document is captured as it is on screen.");

                string folder = DocumentationUtils.DefaultFolder("exports");
                string name = DocumentationUtils.SafeFileName(string.IsNullOrWhiteSpace(req.FileName)
                    ? $"capture_{doc.Title}_{DateTime.Now:yyyyMMdd_HHmmss}" : req.FileName);
                var before = new HashSet<string>(Directory.GetFiles(folder), StringComparer.OrdinalIgnoreCase);
                DateTime start = DateTime.Now.AddSeconds(-2);

                var opts = new ImageExportOptions
                {
                    FilePath = Path.Combine(folder, name),
                    HLRandWFViewsFileType = ImageFileType.PNG,
                    ShadowViewsFileType = ImageFileType.PNG,
                    ImageResolution = ImageResolution.DPI_150,
                    ZoomType = ZoomFitType.FitToPage,
                    FitDirection = FitDirectionType.Horizontal,
                    PixelSize = Math.Max(400, Math.Min(4000, req.PixelSize)),
                };
                bool visible = string.Equals(req.Region, "visible", StringComparison.OrdinalIgnoreCase);
                if (visible && (active == null || active.Id != view.Id))
                {
                    Warnings.Add("region 'visible' works on the active view only; the whole view was captured.");
                    visible = false;
                }
                if (visible) opts.ExportRange = ExportRange.VisibleRegionOfCurrentView;
                else
                {
                    opts.ExportRange = ExportRange.SetOfViews;
                    opts.SetViewsAndSheets(new List<ElementId> { view.Id });
                }
                doc.ExportImage(opts);

                string file = Directory.GetFiles(folder)
                    .Where(f => !before.Contains(f) || File.GetLastWriteTime(f) >= start)
                    .OrderByDescending(File.GetLastWriteTime).FirstOrDefault();
                if (file == null) return Fail($"Revit exported nothing to {folder}.");
                return Ok(new CaptureViewResult { File = file, Document = doc.Title, View = view.Name, ViewType = view.ViewType.ToString() },
                    $"Captured '{view.Name}' of {doc.Title} to {file}.");
            }
            finally
            {
                if (background) doc.Close(false);
            }
        }

        // Only ever called on a document this command opened itself and closes without saving.
        private void ApplyLook(Document doc, View view, CaptureViewRequest req)
        {
            using (var t = new Transaction(doc, "MCP: capture look"))
            {
                t.Start();
                try
                {
                    view.DetailLevel = ViewDetailLevel.Fine;
                    view.DisplayStyle = ParseStyle(req.VisualStyle);
                    if (view is View3D v3 && Direction(req.Orientation, out XYZ forward, out XYZ up))
                        v3.SetOrientation(new ViewOrientation3D(forward.Negate().Multiply(10), up, forward));
                }
                catch (Exception ex) { Warnings.Add($"Look not fully applied: {ex.Message}"); }
                t.Commit();
            }
        }

        private DisplayStyle ParseStyle(string s)
        {
            switch ((s ?? "").Trim().ToLowerInvariant())
            {
                case "hiddenline": return DisplayStyle.HLR;
                case "wireframe": return DisplayStyle.Wireframe;
                case "realistic": return DisplayStyle.Realistic;
                case "consistentcolors": return DisplayStyle.FlatColors;
                case "": case "shaded": return DisplayStyle.ShadingWithEdges;
                default: Warnings.Add($"Unknown visualStyle '{s}'; shaded was used."); return DisplayStyle.ShadingWithEdges;
            }
        }

        /// <summary>Where the camera looks (forward) for a named side; false keeps the view's own orientation.</summary>
        private bool Direction(string side, out XYZ forward, out XYZ up)
        {
            up = XYZ.BasisZ;
            switch ((side ?? "").Trim().ToLowerInvariant())
            {
                case "top": forward = XYZ.BasisZ.Negate(); up = XYZ.BasisY; return true;
                case "bottom": forward = XYZ.BasisZ; up = XYZ.BasisY; return true;
                case "front": forward = XYZ.BasisY; return true;
                case "back": forward = XYZ.BasisY.Negate(); return true;
                case "left": forward = XYZ.BasisX; return true;
                case "right": forward = XYZ.BasisX.Negate(); return true;
                case "": forward = null; return false;
                default: Warnings.Add($"Unknown orientation '{side}'; the view's own was kept."); forward = null; return false;
            }
        }
    }
}

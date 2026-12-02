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
    /// family editor), or a family file that is not open, which is opened, captured and closed without saving.
    /// A document the user has open is never changed; a look (visual style, orientation) is applied only to a
    /// family this command opened itself.
    /// </summary>
    public class CaptureViewEventHandler : ElectricalHandlerBase<CaptureViewRequest, CaptureViewResult>
    {
        public override string GetName() => "capture_view";

        // Revit shows a document when it exports its image, and the document on screen cannot be closed.
        // A family this command opened is closed once the user's document is in front again: now, or on the next call.
        private static readonly List<Document> Pending = new List<Document>();

        protected override AIResult<CaptureViewResult> Run()
        {
            var req = Input ?? new CaptureViewRequest();
            Document original = Doc, doc = Doc;
            bool background = false;
            ClosePending();
            if (!string.IsNullOrWhiteSpace(req.FamilyPath))
            {
                if (!File.Exists(req.FamilyPath)) return Fail($"{req.FamilyPath} does not exist.");
                string full = Path.GetFullPath(req.FamilyPath);
                var open = UiApp.Application.Documents.Cast<Document>().ToList();
                doc = open.FirstOrDefault(d => DocumentationUtils.SameText(d.PathName, full));
                if (doc == null)
                {
                    doc = UiApp.Application.OpenDocumentFile(full);
                    background = !open.Any(d => d.Equals(doc));
                }
            }

            CaptureViewResult result = null;
            string error;
            try { error = Capture(doc, original, background, req, out result); }
            catch (Exception ex) { error = $"capture_view failed: {ex.Message}"; }

            if (background)
            {
                Reactivate(original);
                Pending.Add(doc);
                ClosePending();
                if (Pending.Count > 0)
                    Warnings.Add($"{Pending.Count} family document(s) opened for the capture are still open in Revit, unsaved. " +
                        "They close on the next capture_view, once another document is in front.");
            }
            return error == null ? Ok(result, $"Captured '{result.View}' of {result.Document} to {result.File}.") : Fail(error);
        }

        private void ClosePending()
        {
            foreach (var d in Pending.ToList())
            {
                try
                {
                    if (d.IsValidObject) d.Close(false);
                    Pending.Remove(d);
                }
                catch { /* still the document on screen */ }
            }
        }

        private void Reactivate(Document original)
        {
            try
            {
                if (original.Equals(UiApp.ActiveUIDocument?.Document)) return;
                if (original.IsModelInCloud) UiApp.OpenAndActivateDocument(original.GetCloudModelPath(), new OpenOptions(), false);
                else if (File.Exists(original.PathName)) UiApp.OpenAndActivateDocument(original.PathName);
            }
            catch (Exception ex) { Warnings.Add($"Could not bring {original.Title} back to the front: {ex.Message}"); }
        }

        /// <summary>Returns an error text, or null with the result filled.</summary>
        private string Capture(Document doc, Document original, bool background, CaptureViewRequest req, out CaptureViewResult result)
        {
            result = null;
            View active = doc.Equals(original) ? UiApp.ActiveUIDocument.ActiveView : null;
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
                return $"No view '{req.View}' in {doc.Title}. Views: {string.Join(", ", views.Select(v => v.Name).Take(40))}";

            bool wantsLook = !string.IsNullOrWhiteSpace(req.VisualStyle) || !string.IsNullOrWhiteSpace(req.Orientation);
            if (background) ApplyLook(doc, view, req);
            else if (wantsLook)
                Warnings.Add("visualStyle and orientation are applied only to a family file that is not open in Revit; an open document is captured as it is.");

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
            if (file == null) return $"Revit exported nothing to {folder}.";
            result = new CaptureViewResult { File = file, Document = doc.Title, View = view.Name, ViewType = view.ViewType.ToString() };
            return null;
        }

        // Only ever called on a document this command opened itself and closes without saving.
        private void ApplyLook(Document doc, View view, CaptureViewRequest req)
        {
            using (var t = new Transaction(doc, "MCP: capture look"))
            {
                t.Start();
                try
                {
                    // Reference planes and the connector are far larger than the device and shrink it in the picture.
                    var helpers = new FilteredElementCollector(doc, view.Id)
                        .WherePasses(new ElementMulticlassFilter(new List<Type> { typeof(ReferencePlane), typeof(ConnectorElement) }))
                        .Where(e => e.CanBeHidden(view)).Select(e => e.Id).ToList();
                    if (helpers.Count > 0) view.HideElements(helpers);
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

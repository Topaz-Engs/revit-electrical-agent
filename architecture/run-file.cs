// send_code_to_revit body, transactionMode "none".
// parameters[0] = a .cs file written as a send_code_to_revit body; parameters[1..] are passed to it as its parameters.
// Runs a script from disk, so a long script (build-from-plan.cs) is not pasted into every call.
var code = System.IO.File.ReadAllText((string)parameters[0], System.Text.Encoding.UTF8);
var wrapped = "using System;using System.Linq;using Autodesk.Revit.DB;using Autodesk.Revit.UI;using System.Collections.Generic;" +
              "namespace FromFile{public static class Script{public static object Execute(Document document, object[] parameters){\n" + code + "\n}}}";
var refs = AppDomain.CurrentDomain.GetAssemblies().Where(a => !a.IsDynamic && !string.IsNullOrEmpty(a.Location))
    .Select(a => (Microsoft.CodeAnalysis.MetadataReference)Microsoft.CodeAnalysis.MetadataReference.CreateFromFile(a.Location)).ToList();
var comp = Microsoft.CodeAnalysis.CSharp.CSharpCompilation.Create("FromFile" + Guid.NewGuid().ToString("N"),
    new[] { Microsoft.CodeAnalysis.CSharp.CSharpSyntaxTree.ParseText(wrapped) }, refs,
    new Microsoft.CodeAnalysis.CSharp.CSharpCompilationOptions(Microsoft.CodeAnalysis.OutputKind.DynamicallyLinkedLibrary));
using (var ms = new System.IO.MemoryStream())
{
    var r = comp.Emit(ms);
    if (!r.Success)
        throw new Exception(string.Join("\n", r.Diagnostics.Where(d => d.Severity == Microsoft.CodeAnalysis.DiagnosticSeverity.Error)
            .Select(d => $"line {d.Location.GetLineSpan().StartLinePosition.Line - 1}: {d.GetMessage()}")));
    var asm = System.Reflection.Assembly.Load(ms.ToArray());
    try { return asm.GetType("FromFile.Script").GetMethod("Execute").Invoke(null, new object[] { document, parameters.Skip(1).ToArray() }); }
    catch (System.Reflection.TargetInvocationException e) { throw e.InnerException; }
}

import { z } from "zod";
import fs from "fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { withRevitConnection } from "../utils/ConnectionManager.js";

export function registerCaptureViewTool(server: McpServer) {
  server.tool(
    "capture_view",
    "Take a picture of one view and get the image back, to look at your own work. Without familyPath: the open document " +
      "(project or family editor), captured as it is on screen, nothing is changed. With familyPath: the .rfa is opened in the " +
      "background, its 3D view is shown shaded at fine detail (or as visualStyle/orientation say), captured, and closed without saving. " +
      "Use it after create_family to check the 3D. For several views, sheets or PDF use export_views.",
    {
      familyPath: z.string().optional().describe("Full path of an .rfa to capture in the background. Default: the active document."),
      view: z.string().optional().default("active").describe("'active', '3d' (the first 3D view) or a view name. A background family defaults to its 3D view."),
      region: z.enum(["whole", "visible"]).optional().default("whole").describe("visible = only what is on screen now (active view)"),
      visualStyle: z.enum(["shaded", "hiddenLine", "wireframe", "realistic", "consistentColors"]).optional().describe("With familyPath only. Default shaded."),
      orientation: z.enum(["top", "bottom", "front", "back", "left", "right"]).optional()
        .describe("With familyPath only, 3D view. A face-based family shows its visible face in 'top'. Default: the view's own (isometric)."),
      fileName: z.string().optional().describe("Base file name in Documents\\RevitClaude\\exports"),
      pixelSize: z.number().optional().default(1600).describe("Image width in pixels (400-4000)"),
    },
    async (args) => {
      try {
        const response: any = await withRevitConnection(async (revitClient) => revitClient.sendCommand("capture_view", args));
        const content: any[] = [{ type: "text", text: JSON.stringify(response, null, 2) }];
        const file = response?.Response?.file;
        if (response?.Success && file && fs.existsSync(file))
          content.push({ type: "image", data: fs.readFileSync(file).toString("base64"), mimeType: "image/png" });
        return { content };
      } catch (error) {
        return { content: [{ type: "text", text: `capture_view failed: ${error instanceof Error ? error.message : String(error)}` }] };
      }
    }
  );
}

// Pattern engine: learn one apartment, replicate to another; hosting checks; linear (rail) adapter; config sync.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const { learn, replicate, summarize } = await import("../build/pattern/core.js");
const { buildUnit, hostingConstraints, toPlacements, roleOf } = await import("../build/pattern/adapters/revit-rooms/adapter.js");
const { DEFAULT_OFFICE_CONFIG, loadOfficeConfig, roomTypeId, anchorKind } = await import("../build/pattern/adapters/revit-rooms/config.js");
const { buildLinearUnits } = await import("../build/pattern/adapters/linear/adapter.js");
const { ANCHORS_BY_ROLE } = await import("../build/tools/design_pattern.js");

const here = path.dirname(fileURLToPath(import.meta.url));
const PRIORITY = ["bed", "nightstand", "desk", "tv", "sofa", "kitchen_counter", "sink", "cooktop", "oven", "fridge", "dishwasher", "washing_machine", "dryer",
  "toilet", "basin", "shower", "bath", "boiler", "ac_indoor", "wardrobe", "door", "window", "wall", "room"];
const learnOpts = { anchorPriority: PRIORITY, keepTagPrefixes: ["handle:"], anchorKindsByRole: ANCHORS_BY_ROLE };

/** Synthetic apartment: master bedroom 4000x3500 + kitchen 4000x3000, shifted by dx and with base elevation z. */
function apartment({ prefix, level, dx, z, extraWardrobe = false }) {
  const X = (x) => x + dx;
  const rooms = [
    { key: `${prefix}-MBR`, kind: "Room", source: "Arch", id: 1, number: `${prefix}-01`, name: "חדר שינה הורים", level, areaM2: 14, perimeterM: 15, volumeM3: 38, heightMm: 2700, baseElevationMm: z,
      boundaryMm: [[X(0), 0], [X(4000), 0], [X(4000), 3500], [X(0), 3500]] },
    { key: `${prefix}-KIT`, kind: "Room", source: "Arch", id: 2, number: `${prefix}-02`, name: "מטבח", level, areaM2: 12, perimeterM: 14, volumeM3: 32, heightMm: 2700, baseElevationMm: z,
      boundaryMm: [[X(5000), 0], [X(9000), 0], [X(9000), 3000], [X(5000), 3000]] },
  ];
  const doors = [{ id: 10, source: "Arch", level, xyzMm: [X(0), 2800, z], widthMm: 900, alongWall: [0, 1], facing: [1, 0], fromRoomKey: `${prefix}-MBR` }];
  const furniture = [
    { id: 100, source: "Arch", category: "Furniture", builtInCategory: "OST_Furniture", family: "מיטה זוגית", type: "1600", xyzMm: [X(2000), 1050, z], bboxMinMm: [X(1200), 50, z], bboxMaxMm: [X(2800), 2050, z + 500] },
    { id: 101, source: "Arch", category: "Casework", builtInCategory: "OST_Casework", family: "ארון בגדים", type: "600", xyzMm: [X(3700), 1500, z], bboxMinMm: [X(3400), 500, z], bboxMaxMm: [X(4000), 2500, z + 2400] },
    { id: 102, source: "Arch", category: "Furniture", builtInCategory: "OST_Furniture", family: "מזנון TV", type: "1000", xyzMm: [X(2000), 3275, z], bboxMinMm: [X(1500), 3050, z], bboxMaxMm: [X(2500), 3500, z + 500] },
    { id: 103, source: "Arch", category: "Casework", builtInCategory: "OST_Casework", family: "Kitchen base cabinet", type: "600", xyzMm: [X(6500), 2700, z], bboxMinMm: [X(5000), 2400, z], bboxMaxMm: [X(8000), 3000, z + 900] },
  ];
  if (extraWardrobe) furniture.push({ id: 104, source: "Arch", category: "Casework", builtInCategory: "OST_Casework", family: "ארון", type: "600", xyzMm: [X(3300), 300, z], bboxMinMm: [X(3000), 0, z], bboxMaxMm: [X(3600), 600, z + 2400] });
  return { rooms, doors, furniture };
}

function snapshot(withDevices) {
  const a = apartment({ prefix: "03", level: "03", dx: 0, z: 0 });
  const b = apartment({ prefix: "04", level: "04", dx: 20000, z: 3000, extraWardrobe: true });
  const el = (id, bic, family, type, x, y, z, roomKey) => ({ id, category: bic.replace("OST_", ""), builtInCategory: bic, family, type, typeId: 1, xyzMm: [x, y, z], roomKey, parameters: {} });
  const elements = withDevices ? [
    el(1, "OST_ElectricalFixtures", "TPZ Socket Double", "16A", 900, 100, 400, "03-MBR"),
    el(2, "OST_ElectricalFixtures", "TPZ Socket Double", "16A", 3100, 100, 400, "03-MBR"),
    el(3, "OST_LightingDevices", "TPZ Switch", "1 gang", 100, 2200, 1100, "03-MBR"),
    el(4, "OST_LightingFixtures", "TPZ Downlight", "12W", 2000, 1750, 2700, "03-MBR"),
    el(5, "OST_ElectricalFixtures", "TPZ TV Outlet", "coax", 2000, 3400, 1200, "03-MBR"),
    el(6, "OST_ElectricalFixtures", "TPZ Socket Double", "16A", 6000, 2950, 1150, "03-KIT"),
    el(7, "OST_ElectricalFixtures", "TPZ Socket Double", "16A", 7000, 2950, 1150, "03-KIT"),
  ] : [];
  return { schemaVersion: 2, exportedAt: "", revitVersion: "2026", document: { title: "t", path: "", isWorkshared: false, projectInfo: {} },
    levels: [{ id: 1, name: "03", elevationMm: 0 }, { id: 2, name: "04", elevationMm: 3000 }], links: [], categoryCounts: {},
    rooms: [...a.rooms, ...b.rooms], doors: [...a.doors, ...b.doors], furniture: [...a.furniture, ...b.furniture], windows: [], walls: [],
    elements, raceways: [], panels: [], circuitsWithoutPanel: [], distributionSystems: [], warnings: [] };
}

const cfg = DEFAULT_OFFICE_CONFIG;

/** Three identical floors on one plan (the test building in C:\Topaz\test-models): floor 0 has a socket and a light,
 * floor 1 a socket placed without a room key, so only its height tells which floor it is on. */
function stackedSnapshot() {
  const floors = [0, 1, 2].map((n) => apartment({ prefix: `${n}A`, level: String(n), dx: 0, z: n * 3000 }));
  const el = (id, bic, family, x, y, z, roomKey) => ({ id, category: bic.replace("OST_", ""), builtInCategory: bic, family, type: "", typeId: 1, xyzMm: [x, y, z], roomKey, parameters: {} });
  return { schemaVersion: 2, exportedAt: "", revitVersion: "2025", document: { title: "t", path: "", isWorkshared: false, projectInfo: {} },
    levels: [0, 1, 2, 3].map((n) => ({ id: n + 1, name: String(n), elevationMm: n * 3000 })), links: [], categoryCounts: {},
    rooms: floors.flatMap((f) => f.rooms), doors: floors.flatMap((f) => f.doors), furniture: floors.flatMap((f) => f.furniture), windows: [], walls: [],
    elements: [
      el(1, "OST_ElectricalFixtures", "TPZ Socket Double", 900, 100, 400, "0A-MBR"),
      el(2, "OST_LightingFixtures", "TPZ Downlight", 2000, 1750, 2700, "0A-MBR"),
      el(3, "OST_ElectricalFixtures", "TPZ Socket Double", 3100, 100, 3400, undefined),
    ], raceways: [], panels: [], circuitsWithoutPanel: [], distributionSystems: [], warnings: [] };
}

test("stacked identical floors: a unit takes only its own floor's level, doors, furniture and devices", () => {
  const snap = stackedSnapshot();
  const g = buildUnit(snap, { roomFilter: "0A-" }, cfg);
  assert.equal(g.levelName, "0");
  assert.equal(g.unit.baseZ, 0);
  assert.equal(g.unit.features.filter((f) => f.kind === "door").length, 1);
  assert.equal(g.unit.features.filter((f) => f.kind === "bed").length, 1);
  assert.deepEqual(g.unit.designed.map((d) => d.id).sort(), ["1", "2"]);
  assert.ok(g.warnings.some((w) => w.includes("above the next level")), g.warnings.join("; "));

  const up = buildUnit(snap, { roomFilter: "1A-" }, cfg);
  assert.equal(up.levelName, "1");
  assert.equal(up.unit.baseZ, 3000);
  assert.deepEqual(up.unit.designed.map((d) => d.id), ["3"]);

  // A ceiling light whose origin sits above the next level (seen live: 3838 mm on a 3000 mm storey) stays on its own level.
  snap.elements.push({ ...snap.elements[1], id: 4, xyzMm: [2000, 1750, 3838], level: "0" });
  assert.deepEqual(buildUnit(snap, { roomFilter: "0A-" }, cfg).unit.designed.map((d) => d.id).sort(), ["1", "2", "4"]);
  assert.deepEqual(buildUnit(snap, { roomFilter: "1A-" }, cfg).unit.designed.map((d) => d.id), ["3"]);

  // A level filter picks that floor's rooms only.
  assert.deepEqual(buildUnit(snap, { levelName: "2" }, cfg).rooms.map((r) => r.number).sort(), ["2A-01", "2A-02"]);
});

test("office-config/default.json is the embedded default", () => {
  const file = JSON.parse(fs.readFileSync(path.join(here, "..", "..", "..", "office-config", "default.json"), "utf8"));
  assert.deepEqual(file.roomTypes.map((r) => r.id), cfg.roomTypes.map((r) => r.id));
  assert.deepEqual(file.anchors.map((a) => a.kind), cfg.anchors.map((a) => a.kind));
  assert.deepEqual(file.hosting, cfg.hosting);
  assert.deepEqual(file.heights, cfg.heights);
  const merged = loadOfficeConfig(path.join(here, "..", "..", "..", "office-config", "default.json"));
  assert.equal(merged.roomTypes.length, cfg.roomTypes.length);
});

test("room types and anchors are recognised in Hebrew and English", () => {
  assert.equal(roomTypeId("חדר שינה הורים", cfg), "master_bedroom");
  assert.equal(roomTypeId("ח.שינה 2", cfg), "bedroom");
  assert.equal(roomTypeId('ממ"ד', cfg), "mamad");
  assert.equal(roomTypeId("Kitchen", cfg), "kitchen");
  assert.equal(roomTypeId("חלל", cfg), "other");
  assert.equal(anchorKind("כיור רחצה", cfg).kind, "basin");
  assert.equal(anchorKind("Kitchen Sink 600", cfg).kind, "sink");
  assert.equal(anchorKind("ארון בגדים", cfg).kind, "wardrobe");
  assert.equal(anchorKind("ארון בגדים", cfg).blocksWall, true);
  assert.equal(anchorKind("Generic chair", cfg), undefined);
});

test("device roles from category and name", () => {
  const e = (bic, family, type = "") => ({ id: 1, category: "", builtInCategory: bic, family, type, typeId: 1, parameters: {} });
  assert.equal(roleOf(e("OST_ElectricalFixtures", "TPZ Socket")), "socket");
  assert.equal(roleOf(e("OST_ElectricalFixtures", "שקע תלת פאזי 25A")), "socket_3ph");
  assert.equal(roleOf(e("OST_ElectricalFixtures", "מפסק תריס")), "shutter");
  assert.equal(roleOf(e("OST_LightingDevices", "Switch")), "switch");
  assert.equal(roleOf(e("OST_LightingFixtures", "Emergency exit")), "emergency");
  assert.equal(roleOf(e("OST_DataDevices", "TV outlet")), "tv");
  assert.equal(roleOf(e("OST_ElectricalEquipment", "Panel")), "panel");
});

test("read unit: rooms, walls with inward normals, anchors against their wall, door handle side", () => {
  const b = buildUnit(snapshot(true), { roomFilter: "03-" }, cfg);
  assert.equal(b.unit.type, "apartment");
  assert.deepEqual(b.roomTypes, { "03-MBR": "master_bedroom", "03-KIT": "kitchen" });
  const walls = b.unit.features.filter((f) => f.kind === "wall" && f.parent === "03-MBR");
  assert.equal(walls.length, 4);
  const south = walls.find((w) => w.point[1] === 0 && w.dir[0] === 1);
  assert.deepEqual(south.normal, [0, 1]);
  const bed = b.unit.features.find((f) => f.kind === "bed");
  assert.deepEqual(bed.dir, [1, 0]);
  assert.equal(bed.length, 1600);
  assert.ok(b.unit.features.find((f) => f.kind === "wardrobe").tags.includes("blocks-wall"));
  const door = b.unit.features.find((f) => f.kind === "door");
  assert.ok(door.tags.includes("handle:left"));
  assert.equal(b.unit.designed.length, 7);
  assert.equal(b.unit.designed.find((d) => d.id === "4").host, "ceiling");
});

test("learn: rules are relative to bed, door, TV unit, kitchen counter and room centre", () => {
  const b = buildUnit(snapshot(true), { roomFilter: "03-" }, cfg);
  const p = learn(b.unit, learnOpts);
  assert.equal(p.rules.length, 7, p.notes.join("; "));
  const bedSockets = p.rules.filter((r) => r.anchorKind === "bed" && r.role === "socket");
  assert.equal(bedSockets.length, 2);
  assert.deepEqual(bedSockets.map((r) => r.along).sort((a, b) => a - b), [-1100, 1100]);
  assert.ok(bedSockets.every((r) => r.height === 400 && r.across === -950));
  const sw = p.rules.find((r) => r.role === "switch");
  assert.equal(sw.anchorKind, "door");
  assert.deepEqual(sw.anchorTags, ["handle:left"]);
  assert.equal(sw.height, 1100);
  assert.equal(p.rules.find((r) => r.role === "light").anchorKind, "room");
  assert.equal(p.rules.find((r) => r.role === "tv").anchorKind, "tv");
  assert.equal(p.rules.filter((r) => r.anchorKind === "kitchen_counter").length, 2);
});

test("replicate: same offsets in the other apartment, level 04 as Schedule Level, wardrobe moves a socket", () => {
  const snap = snapshot(true);
  const tpl = buildUnit(snap, { roomFilter: "03-" }, cfg);
  const pattern = learn(tpl.unit, learnOpts);
  const tgt = buildUnit(snap, { roomFilter: "04-" }, cfg);
  const placed = replicate(pattern, tgt.unit, hostingConstraints(cfg, []), { slideStepMm: 100, slideMaxMm: 600, fallbackKinds: ["wall"] });
  const s = summarize(placed);
  assert.equal(s.total, 7);
  assert.equal(s.byStatus.dropped ?? 0, 0, JSON.stringify(s.dropped));
  // left bed socket lands at the same offset, 3000 mm higher, 20 m to the right
  const left = placed.find((p) => p.role === "socket" && p.point[0] < 22000);
  assert.deepEqual(left.point, [20900, 100, 3400]);
  assert.equal(left.status, "placed");
  // right bed socket: the extra wardrobe (x 23000..23600) blocks it, so it slides
  const right = placed.find((p) => p.role === "socket" && p.point[0] > 22000 && p.point[0] < 24000 && p.point[1] < 1000);
  assert.equal(right.status, "moved");
  assert.ok(right.point[0] < 22950 || right.point[0] > 23650, `still behind the wardrobe: ${right.point}`);
  // light at the room centre, ceiling; switch by the door at 1100
  assert.deepEqual(placed.find((p) => p.role === "light").point, [22000, 1750, 5700]);
  assert.deepEqual(placed.find((p) => p.role === "switch").point, [20100, 2200, 4100]);
  // counter sockets above the counter are allowed (height 1150 > counter 900)
  assert.equal(placed.filter((p) => p.parent === "04-KIT" && p.status === "placed").length, 2);
  const pl = toPlacements(placed, tgt.levelName, tgt.unit.id);
  assert.equal(pl.length, 7);
  assert.ok(pl.every((p) => p.scheduleLevel === "04" && p.levelName === "04"));
  assert.equal(pl.find((p) => p.role === "light").hostMode, "ceiling");
  assert.equal(pl.find((p) => p.role === "socket").hostMode, "wall");
});

test("hosting checks: behind counter at 300 mm fails, above it passes; door frame; non-clean wall", () => {
  const snap = snapshot(false);
  snap.walls = [{ id: 900, source: "Arch", type: "קיר זכוכית", startMm: [4000, 0], endMm: [4000, 3500], thicknessMm: 12 }];
  const b = buildUnit(snap, { roomFilter: "03-" }, cfg);
  const room = b.unit.features.find((f) => f.kind === "room" && f.parent === "03-KIT");
  const run = (role, point, parent = "03-KIT") => {
    const c = { ruleId: "t", role, parent, feature: room, point, heightMm: point[2] };
    for (const k of hostingConstraints(cfg, [])) { const v = k(c, b.unit); if (!v.ok) return v; }
    return { ok: true };
  };
  assert.equal(run("socket", [6000, 2950, 300]).check, "behind-furniture");
  assert.equal(run("socket", [6000, 2950, 1150]).ok, true);
  assert.equal(run("socket", [50, 2600, 300], "03-MBR").check, "opening");
  assert.equal(run("switch", [100, 2200, 1100], "03-MBR").ok, true);
  assert.equal(run("socket", [3950, 3000, 300], "03-MBR").check, "wall"); // east wall is glass
  assert.equal(run("light", [3950, 3000, 2700], "03-MBR").ok, true); // ceiling devices do not care about walls
  assert.notEqual(run("socket", [50, 2600, 2300], "03-MBR").check, "opening"); // heater socket above the door head is fine (review 2026-11-10)
  // window 1000 wide in the kitchen north wall, sill 1100, head 2100: in the opening fails, under the sill or over the head (shutter motor) passes
  snap.windows = [{ id: 77, source: "Arch", xyzMm: [6500, 3000, 1100], widthMm: 1000, sillMm: 1100, headMm: 2100, roomKeys: ["03-KIT"] }];
  const bw = buildUnit(snap, { roomFilter: "03-" }, cfg);
  const runW = (z) => { const c = { ruleId: "t", role: "socket", parent: "03-KIT", feature: room, point: [6500, 2950, z], heightMm: z }; for (const k of hostingConstraints(cfg, [])) { const v = k(c, bw.unit); if (!v.ok) return v.check; } return "ok"; };
  assert.equal(runW(1500), "opening");
  assert.equal(runW(2600), "ok");
});

test("placement config: forced instance params by family, workset by category, provenance appended", async () => {
  const { applyPlacementConfig } = await import("../build/pattern/adapters/revit-rooms/placement.js");
  const cfgP = { instanceParams: [{ familyMatch: "wp", set: { "Symbol offset": 0 } }], worksets: { "Lighting Fixtures": "EL_040_Lighting" } };
  const a = applyPlacementConfig({ familyName: "Tpz_3D_EF_Socket 1-ph Under Plaster WP", category: "Electrical Fixtures", parameters: { Comments: "מקרר" } }, cfgP, "Claude: derived from 02");
  assert.deepEqual(a.parameters, { Comments: "מקרר", "Symbol offset": "0" });
  assert.deepEqual(a.appendParameters, { Comments: "Claude: derived from 02" });
  assert.equal(a.workset, undefined);
  const b = applyPlacementConfig({ familyName: "Tpz_3D_LF_ Lighting Pointes", category: "Lighting Fixtures", parameters: { "Symbol offset": "5" } }, cfgP);
  assert.equal(b.workset, "EL_040_Lighting");
  assert.equal(b.appendParameters, undefined);
  const c = applyPlacementConfig({ familyName: "X WP", category: "Electrical Fixtures", parameters: { "Symbol offset": "5" } }, cfgP);
  assert.equal(c.parameters["Symbol offset"], "5"); // explicit value on the placement wins
});

test("linear adapter: poles learned on one station continue along the whole alignment", () => {
  const alignment = { id: "track-A", points: [[0, 0, 0], [300000, 0, 0]], stationLengthMm: 60000, baseZ: 0 };
  const designed = [
    { id: "pole-1", role: "catenary_pole", point: [10000, -3000, 0], props: { family: "OCS Pole" } },
    { id: "signal-1", role: "signal", point: [500, 2500, 0] },
  ];
  const units = buildLinearUnits(alignment, designed);
  assert.equal(units.length, 5);
  const pattern = learn(units[0], { anchorPriority: ["station_start", "centerline"], maxAnchorDistanceMm: 20000 });
  assert.equal(pattern.rules.length, 2);
  const pole = pattern.rules.find((r) => r.role === "catenary_pole");
  assert.equal(pole.along, 10000);
  assert.equal(pole.across, 3000); // right of travel
  const all = units.slice(1).flatMap((u) => replicate(pattern, u));
  assert.equal(all.length, 8);
  assert.deepEqual(all.filter((p) => p.role === "catenary_pole").map((p) => p.point[0]), [70000, 130000, 190000, 250000]);
  assert.ok(all.every((p) => p.status === "placed"));
});

test("tools: read → learn → replicate through MCP, proposal + HTML preview written", async () => {
  const os = await import("os");
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { registerDesignPatternTools } = await import("../build/tools/design_pattern.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dbe-"));
  const snapPath = path.join(dir, "model.json");
  fs.writeFileSync(snapPath, JSON.stringify(snapshot(true)));
  const server = new McpServer({ name: "t", version: "1" });
  registerDesignPatternTools(server);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "c", version: "1" });
  await client.connect(b);
  const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
  const read = await call("read_design_unit", { snapshotPath: snapPath, roomFilter: "03-" });
  assert.equal(read.unitType, "apartment");
  assert.equal(read.featuresByKind.bed, 1);
  const learned = await call("learn_design_pattern", { snapshotPath: snapPath, roomFilter: "03-" });
  assert.equal(learned.rules, 7);
  assert.ok(fs.existsSync(learned.patternPath));
  const rep = await call("replicate_design_pattern", { patternPath: learned.patternPath, snapshotPath: snapPath, targets: [{ roomFilter: "04-", id: "apt-04" }] });
  assert.equal(rep.placements, 7);
  assert.equal(rep.byStatus.moved, 1);
  const proposal = JSON.parse(fs.readFileSync(rep.proposalPath, "utf8"));
  assert.ok(proposal.placements.every((p) => p.scheduleLevel === "04" && p.location && p.hostMode));
  const html = fs.readFileSync(rep.previewPath, "utf8");
  assert.ok(html.includes("<svg") && html.includes("apt-04"));
  const auto = await call("replicate_design_pattern", { patternPath: learned.patternPath, snapshotPath: snapPath, targetsAuto: {} });
  assert.equal(auto.perUnit.length, 1, JSON.stringify(auto));
  assert.equal(auto.perUnit[0].unit, "04");
  assert.equal(auto.perUnit[0].type, "A");
  // Another floor's snapshot: none of the template's room keys exist there, the type comes from the stored signature.
  const otherPath = path.join(dir, "other.json");
  fs.writeFileSync(otherPath, JSON.stringify(snapshot(true)).replace(/"(0[34])-(MBR|KIT)"/g, '"F2-$1-$2"'));
  const cross = await call("replicate_design_pattern", { patternPath: learned.patternPath, snapshotPath: otherPath, targetsAuto: {}, outputPath: path.join(dir, "cross.json") });
  assert.deepEqual(cross.perUnit?.map((u) => u.type), ["A", "A"], JSON.stringify(cross));
  const units = await call("list_design_units", { snapshotPath: snapPath });
  assert.equal(units.apartments, 2);
  assert.equal(units.rows.find((r) => r.id === "03").devices, 7);
  const chk = await call("check_hosting", { snapshotPath: snapPath, roomFilter: "03-", role: "socket", x: 6000, y: 2950, z: 300 });
  assert.equal(chk.check, "behind-furniture");
});

test("units: apartments from room numbers, type labels, mirrored plan detection, auto targets", async () => {
  const { listApartments, detectMirrored, apartmentIdOf } = await import("../build/pattern/adapters/revit-rooms/units.js");
  assert.equal(apartmentIdOf({ number: "03-01-3", key: "k" }), "03-01");
  assert.equal(apartmentIdOf({ number: "301", key: "k" }), "301");
  assert.equal(apartmentIdOf({ number: "0412", key: "k" }), "041");
  const snap = snapshot(true);
  // a mirrored copy of apartment 03 on level 05: x -> 40000 - x
  const mirror = (pts) => pts.map(([x, y]) => [40000 - x, y]);
  for (const r of snapshot(false).rooms.filter((r) => r.key.startsWith("03-"))) snap.rooms.push({ ...r, key: r.key.replace("03-", "05-"), number: r.number.replace("03-", "05-"), level: "05", baseElevationMm: 6000, boundaryMm: mirror(r.boundaryMm) });
  const base = snapshot(false);
  for (const f of base.furniture.filter((f) => f.roomKey === undefined && f.xyzMm[0] < 10000)) {
    snap.furniture.push({ ...f, id: f.id + 500, xyzMm: [40000 - f.xyzMm[0], f.xyzMm[1], 6000], bboxMinMm: [40000 - f.bboxMaxMm[0], f.bboxMinMm[1], 6000], bboxMaxMm: [40000 - f.bboxMinMm[0], f.bboxMaxMm[1], 6000 + (f.bboxMaxMm[2] - f.bboxMinMm[2])] });
  }
  for (const d of base.doors.filter((d) => d.xyzMm[0] < 10000)) snap.doors.push({ ...d, id: d.id + 500, xyzMm: [40000 - d.xyzMm[0], d.xyzMm[1], 6000], facing: [-d.facing[0], d.facing[1]], fromRoomKey: d.fromRoomKey.replace("03-", "05-") });
  snap.levels.push({ id: 3, name: "05", elevationMm: 6000 });
  const apts = listApartments(snap, cfg);
  assert.deepEqual(apts.map((a) => a.id).sort(), ["03", "04", "05"]);
  assert.ok(apts.every((a) => a.type === "A"), JSON.stringify(apts.map((a) => [a.id, a.type, a.signature])));
  const tpl = snap.rooms.filter((r) => r.key.startsWith("03-"));
  assert.equal(detectMirrored(tpl, snap.rooms.filter((r) => r.key.startsWith("04-")), cfg).mirrored, false);
  const m = detectMirrored(tpl, snap.rooms.filter((r) => r.key.startsWith("05-")), cfg);
  assert.equal(m.mirrored, true);
  assert.equal(m.axis, "x");
  // replicate to the mirrored apartment: the left bed socket must land on the mirrored side
  const t = buildUnit(snap, { roomFilter: "03-" }, cfg);
  const p = learn(t.unit, learnOpts);
  const u = buildUnit(snap, { roomFilter: "05-", mirrored: true }, cfg);
  const placed = replicate(p, u.unit, hostingConstraints(cfg, []), { fallbackKinds: ["wall"] });
  const sockets = placed.filter((x) => x.role === "socket" && x.parent === "05-MBR").map((x) => x.point[0]).sort((a, b) => a - b);
  assert.deepEqual(sockets, [40000 - 3100, 40000 - 900]);
});

test("real-model lessons: link levels by door elevation, duplicate rooms, door grouping, per-bedroom rules, ceiling devices need no wall", async () => {
  const { listApartments, groupRoomsByDoors } = await import("../build/pattern/adapters/revit-rooms/units.js");
  const { dedupeRooms } = await import("../build/pattern/adapters/revit-rooms/adapter.js");
  // Two bedrooms + living, linked rooms with the architect's level "09" at a wrong elevation; running room numbers; a
  // duplicate copy of every room at the same spot; an entrance door to a corridor.
  const z = 7580, linkZ = 9140;
  const room = (key, number, name, x0, x1, y0, y1) => ({ key, kind: "Room", source: "Arch", id: 1, number, name, level: "09", areaM2: ((x1 - x0) * (y1 - y0)) / 1e6, perimeterM: 1, heightMm: 2700, baseElevationMm: linkZ,
    boundaryMm: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], centerMm: [(x0 + x1) / 2, (y0 + y1) / 2] });
  const rooms = [
    room("L1:711", "711", "סלון", 0, 6000, 0, 4000), room("L1:712", "712", "ח. שינה", 0, 3500, 4200, 7500), room("L1:713", "713", "ח. שינה", 3700, 6000, 4200, 7500),
    room("L1:900", "900", "מסדרון", -3000, -200, 0, 7500),
    room("L1:714", "714", "מטבח", 6000, 9000, 0, 4000), // open to the living room: no door
    room("L1:2082", "2082", "סלון", 0, 6000, 0, 4000), room("L1:2083", "2083", "ח. שינה", 0, 3500, 4200, 7500), room("L1:2084", "2084", "ח. שינה", 3700, 6000, 4200, 7500),
  ];
  const door = (id, x, y, facing) => ({ id, source: "Arch", level: "09", xyzMm: [x, y, z], widthMm: 900, alongWall: [1, 0], facing, wallThicknessMm: 200 });
  const doors = [door(1, 1000, 4100, [0, 1]), door(2, 4800, 4100, [0, 1]), door(3, -100, 2000, [1, 0]), door(4, 1000, 4100, [0, 1]) /* duplicate */];
  doors[2].alongWall = [0, 1];
  doors.push({ ...door(5, 9000, 2000, [1, 0]), alongWall: [0, 1] }); // kitchen door to the outside: still joins by the shared wall
  const snap = { schemaVersion: 2, exportedAt: "", revitVersion: "2025", document: { title: "t", path: "", isWorkshared: false, projectInfo: {} },
    levels: [{ id: 1, name: "01", elevationMm: 4280 }, { id: 2, name: "02", elevationMm: 7580 }, { id: 3, name: "09", elevationMm: 29140 }], links: [], categoryCounts: {},
    rooms, doors, furniture: [], windows: [], walls: [],
    elements: [
      { id: 1, category: "Fire Alarm Devices", builtInCategory: "OST_FireAlarmDevices", family: "Detector", type: "smoke", typeId: 1, xyzMm: [3000, 2000, z + 2700], hostCategory: "Ceilings", parameters: {} },
      { id: 2, category: "Lighting Devices", builtInCategory: "OST_LightingDevices", family: "Switch", type: "1g", typeId: 1, xyzMm: [1700, 4250, z + 1100], parameters: {} },
      { id: 3, category: "Electrical Fixtures", builtInCategory: "OST_ElectricalFixtures", family: "Socket", type: "16A", typeId: 1, xyzMm: [5000, 4250, z + 300], parameters: {} },
      { id: 4, category: "Electrical Fixtures", builtInCategory: "OST_ElectricalFixtures", family: "Socket", type: "16A", typeId: 1, xyzMm: [5500, 4250, z + 300], parameters: {} },
    ], raceways: [], panels: [], circuitsWithoutPanel: [], distributionSystems: [], warnings: [] };

  assert.equal(dedupeRooms(rooms).length, 5, "duplicate rooms at the same spot collapse");
  const groups = groupRoomsByDoors(snap, dedupeRooms(rooms), cfg);
  assert.deepEqual(groups.map((g) => g.map((r) => r.number).sort()), [["711", "712", "713", "714"]], "door-connected rooms + the open kitchen form the apartment, corridor excluded");
  assert.equal(listApartments(snap, cfg, { levelName: "09" }).length, 0, "level filter uses the host level");
  const apts = listApartments(snap, cfg, { levelName: "02" });
  assert.equal(apts.length, 1); assert.equal(apts[0].rooms.length, 4); assert.equal(apts[0].level, "02");

  const built = buildUnit(snap, { roomKeys: ["L1:711", "L1:712", "L1:713"] }, cfg);
  assert.equal(built.unit.features.filter((f) => f.kind === "door" && f.parent === "L1:712").length, 1, "duplicate door collapsed");
  assert.equal(buildUnit(snap, { levelName: "02", roomFilter: "71" }, cfg).rooms.length, 4, "levelName selects by host level");
  assert.equal(built.levelName, "02", "host level comes from the doors' elevation, not the link level name");
  assert.equal(built.unit.baseZ, 7580);
  assert.ok(built.unit.parentOrder.length === 3);

  const pattern = learn(built.unit, { ...learnOpts, anchorKindsByRole: { ...ANCHORS_BY_ROLE, fire: ["room"] } });
  const byRole = (role) => pattern.rules.filter((r) => r.role === role);
  assert.equal(byRole("switch")[0].parentOrdinal, 0, "switch belongs to the first bedroom");
  assert.ok(byRole("socket").every((r) => r.parentOrdinal === 1), "sockets belong to the second bedroom");
  // replicate onto itself: each bedroom gets only its own rules, the detector needs no wall
  const placed = replicate(pattern, built.unit, hostingConstraints(cfg), { tryMirror: false });
  const sum = summarize(placed);
  assert.equal(sum.total, 4, `one placement per designed device, got ${JSON.stringify(sum)}`);
  assert.equal(sum.byStatus.dropped ?? 0, 0, JSON.stringify(sum.dropped));
  assert.equal(placed.filter((p) => p.parent === "L1:713" && p.role === "socket").length, 2);
  assert.equal(placed.filter((p) => p.parent === "L1:712" && p.role === "socket").length, 0);
});

test("wall devices inside the wall thickness (outside every room polygon) are assigned to the room they face and learned", () => {
  const snap = snapshot(true);
  // a shutter feed 100 mm outside the bedroom's south wall line (inside the 200 mm wall), no roomKey from Revit
  snap.elements.push({ id: 8, category: "Electrical Fixtures", builtInCategory: "OST_ElectricalFixtures", family: "TPZ Shutter", type: "feed", typeId: 1, xyzMm: [2500, -100, 2200], parameters: {} });
  // and one 1 m away from any room: ignored
  snap.elements.push({ id: 9, category: "Electrical Fixtures", builtInCategory: "OST_ElectricalFixtures", family: "TPZ Socket Double", type: "16A", typeId: 1, xyzMm: [2500, -1000, 300], parameters: {} });
  const t = buildUnit(snap, { roomFilter: "03-" }, cfg);
  const shutter = t.unit.designed.find((d) => d.id === "8");
  assert.ok(shutter, "in-wall device is kept");
  assert.equal(shutter.parent, "03-MBR");
  assert.equal(shutter.host, "wall");
  assert.ok(!t.unit.designed.find((d) => d.id === "9"), "a device far from every room is not assigned");
  const pattern = learn(t.unit, learnOpts);
  assert.ok(pattern.rules.some((r) => r.designedId === "8" || r.source?.designedId === "8" || JSON.stringify(r).includes('"8"')), "rule learned for the in-wall device");
  const target = buildUnit(snap, { roomFilter: "04-" }, cfg);
  const placed = replicate(pattern, target.unit, hostingConstraints(cfg), {});
  const twin = placed.filter((p) => p.status !== "dropped" && p.role === shutter.role && Math.abs(p.point[0] - 22500) < 1);
  assert.equal(twin.length, 1, "replicated once in the twin bedroom");
  assert.ok(Math.abs(twin[0].point[1] - -100) < 1, "at the same in-wall offset (the target wall line)");
});

test("audit: a wall device standing free in the room is floating, and the door swing catches it", async () => {
  const { auditUnit } = await import("../build/pattern/adapters/revit-rooms/adapter.js");
  const snap = snapshot(true);
  // Review 2026-11-18: a double socket 480 mm off the wall at 800 mm, inside the mamad door swing.
  snap.elements.push({ id: 9, category: "ElectricalFixtures", builtInCategory: "OST_ElectricalFixtures", family: "TPZ Socket Double", type: "16A", typeId: 1,
    xyzMm: [500, 2800, 800], roomKey: "03-MBR", parameters: { Comments: "Claude: derived from 02" } });
  const b = buildUnit(snap, { roomFilter: "03-" }, cfg);
  const v = auditUnit(b, cfg);
  const mine = v.filter((x) => x.id === "9").map((x) => x.check).sort();
  assert.deepEqual(mine, ["door-swing", "floating"]);
  assert.equal(v.filter((x) => x.id === "1").length, 0, "a socket on the wall by the bed is fine");
  // a floor box stays allowed
  const low = auditUnit(buildUnit({ ...snap, elements: [{ ...snap.elements.at(-1), id: 10, xyzMm: [2000, 1000, 50] }] }, { roomFilter: "03-" }, cfg), cfg);
  assert.equal(low.filter((x) => x.check === "floating").length, 0);
  // only Claude's devices are judged when asked
  assert.deepEqual([...new Set(auditUnit(b, cfg, (d) => String(d.props?.comments ?? "").startsWith("Claude")).map((x) => x.id))], ["9"]);
});

test("measure: kept, moved, deleted and what the designer added", async () => {
  const { measureRun } = await import("../build/pattern/adapters/revit-rooms/measure.js");
  const before = snapshot(true);
  for (const e of before.elements.slice(0, 3)) e.parameters = { Comments: "Claude: derived from 02" };
  const after = structuredClone(before);
  after.elements = after.elements.filter((e) => e.id !== 3);
  after.elements.find((e) => e.id === 2).xyzMm[0] += 300;
  after.elements.push({ id: 50, category: "ElectricalFixtures", builtInCategory: "OST_ElectricalFixtures", family: "TPZ Socket Double", type: "16A", typeId: 1, xyzMm: [3900, 3000, 400], parameters: {} });
  // another floor does not count
  after.elements.push({ id: 51, category: "ElectricalFixtures", builtInCategory: "OST_ElectricalFixtures", family: "TPZ Socket Double", type: "16A", typeId: 1, xyzMm: [20900, 100, 3400], parameters: {} });
  const r = measureRun(before, after, { levelName: "03" });
  assert.equal(r.claudePlaced, 3);
  assert.deepEqual([r.kept, r.moved, r.deleted, r.addedByDesigner], [1, 1, 1, 1]);
  assert.equal(r.keptShare, 0.333);
  assert.equal(r.correctionsPer100, 100);
  assert.equal(r.changes.find((c) => c.id === 2).movedMm, 300);
  assert.equal(r.byRole.switch.deleted, 1);
});

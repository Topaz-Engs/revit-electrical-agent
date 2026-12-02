// Revit rooms adapter: turns a model snapshot into pattern-engine Units (an apartment = a group
// of rooms, or a single room), supplies the hosting constraints, and turns the engine's output
// into placements for place_electrical_element.
import { ModelSnapshot, SnapshotRoom, SnapshotElement, SnapshotFurniture, SnapshotDoor, SnapshotWindow, SnapshotWall } from "../../../analysis/snapshot.js";
import { pointInPolygon, Pt2 as P2 } from "../../../analysis/rules.js";
import { Candidate, Constraint, Designed, Feature, Placed, Pt2, Pt3, Unit, dot, leftOf, len, sub, unit as unitVec } from "../../core.js";
import { OfficeConfig, anchorKind, roomTypeId } from "./config.js";

export interface UnitSelector {
  /** Room keys of the unit. */
  roomKeys?: string[];
  /** Rooms whose number/name/key contains this text (e.g. apartment "03-01"). */
  roomFilter?: string;
  /** Rooms on levels whose name contains this text. */
  levelName?: string;
  /** Unit id; default from the filter. */
  id?: string;
  mirrored?: boolean;
}

// ---- role classification of the engineer's devices ----
const RX = {
  switch: /switch|מפסק|dimmer|עמעם|לחצן/i,
  shutter: /shutter|תריס/i,
  tv: /\btv\b|טלוויזיה|coax|אנטנה/i,
  data: /data|rj45|תקשורת|network|lan|telephone|טלפון/i,
  ac: /\bac\b|מזגן|hvac|מעבה|fcu/i,
  threePhase: /3[- ]?ph|תלת|3p\b|25a|32a|three/i,
  panel: /panel|לוח/i,
  bell: /bell|פעמון|intercom|אינטרקום/i,
  emergency: /emerg|חירום|exit|יציאה/i,
  light: /light|תאורה|גוף|downlight|spot|שקוע/i,
};

export function roleOf(e: SnapshotElement): string {
  const t = `${e.family ?? ""} ${e.type ?? ""}`;
  switch (e.builtInCategory) {
    case "OST_LightingFixtures": return RX.emergency.test(t) ? "emergency" : "light";
    case "OST_LightingDevices": return RX.shutter.test(t) ? "shutter" : "switch";
    case "OST_ElectricalEquipment": return "panel";
    case "OST_DataDevices": case "OST_CommunicationDevices": return RX.tv.test(t) ? "tv" : "data";
    case "OST_FireAlarmDevices": return "fire";
    case "OST_SecurityDevices": return "security";
    case "OST_ElectricalFixtures":
      if (RX.switch.test(t)) return RX.shutter.test(t) ? "shutter" : "switch";
      if (RX.tv.test(t)) return "tv";
      if (RX.data.test(t)) return "data";
      if (RX.ac.test(t)) return "ac";
      if (RX.threePhase.test(t)) return "socket_3ph";
      if (RX.bell.test(t)) return "bell";
      return "socket";
    default: return e.category?.toLowerCase().replace(/\s+/g, "_") ?? "other";
  }
}

// ---- unit building ----
const p2 = (a: number[]): Pt2 => [a[0], a[1]];
const p3 = (a: number[], z = 0): Pt3 => [a[0], a[1], a.length > 2 ? a[2] : z];

/** Architect models sometimes hold the same room twice at one spot (design options, duplicate link instances): keep one. */
export function dedupeRooms(rooms: SnapshotRoom[]): SnapshotRoom[] {
  const kept: SnapshotRoom[] = [];
  const centroid = (r: SnapshotRoom): Pt2 => r.centerMm ? p2(r.centerMm) : [r.boundaryMm!.reduce((s, p) => s + p[0], 0) / r.boundaryMm!.length, r.boundaryMm!.reduce((s, p) => s + p[1], 0) / r.boundaryMm!.length];
  for (const r of rooms) {
    const c = centroid(r);
    const dup = kept.some((k) => Math.abs(k.areaM2 - r.areaM2) <= Math.max(0.3, 0.05 * r.areaM2) && len(sub(centroid(k), c)) < 300 && Math.abs((k.baseElevationMm ?? 0) - (r.baseElevationMm ?? 0)) < 1000);
    if (!dup) kept.push(r);
  }
  return kept;
}

/** Doors the architect model holds twice at one spot (design options, duplicate link) collapse to one. */
export function dedupeDoors(doors: SnapshotDoor[]): SnapshotDoor[] {
  const kept: SnapshotDoor[] = [];
  for (const d of doors) {
    if (!kept.some((k) => Math.hypot(k.xyzMm[0] - d.xyzMm[0], k.xyzMm[1] - d.xyzMm[1]) < 100 && Math.abs(k.xyzMm[2] - d.xyzMm[2]) < 500)) kept.push(d);
  }
  return kept;
}

/**
 * Host level of a room by elevation: where its doors (or furniture) stand in host coordinates, nearest host level.
 * Linked rooms carry the architect's level names and elevations, which can differ from the host's.
 */
const medianOf = (v: number[]) => { const a = [...v].sort((x, y) => x - y); return a.length ? a[Math.floor(a.length / 2)] : undefined; };
/**
 * Identical floors stacked on one plan all match a room in 2D, so the doors and furniture found for a room come from
 * every floor. Group their elevations into storeys (gap > 1500 mm) and keep the storey nearest the room's own
 * elevation; with one storey this is the plain median, as before.
 */
export function storeyZ(zs: number[], refZ: number | undefined): number | undefined {
  if (zs.length === 0) return undefined;
  const sorted = [...zs].sort((a, b) => a - b);
  const groups: number[][] = [[sorted[0]]];
  for (const z of sorted.slice(1)) {
    const g = groups[groups.length - 1];
    if (z - g[g.length - 1] > 1500) groups.push([z]); else g.push(z);
  }
  if (groups.length === 1) return medianOf(groups[0]);
  const pick = refZ === undefined
    ? groups.reduce((a, b) => (b.length > a.length ? b : a))
    : groups.reduce((a, b) => (Math.abs(medianOf(b)! - refZ) < Math.abs(medianOf(a)! - refZ) ? b : a));
  return medianOf(pick);
}

const floorZCache = new WeakMap<ModelSnapshot, Map<string, number | undefined>>();
export function roomHostLevel(snap: ModelSnapshot, room: SnapshotRoom): string | undefined {
  // Floor of the whole (source, link level) group from its doors: rooms without doors (open kitchens) inherit it.
  let cache = floorZCache.get(snap);
  if (!cache) { cache = new Map(); floorZCache.set(snap, cache); }
  const groupKey = `${room.source}|${room.level}`;
  if (!cache.has(groupKey)) {
    const group = snap.rooms.filter((r) => r.source === room.source && r.level === room.level && r.boundaryMm && r.boundaryMm.length >= 3);
    cache.set(groupKey, storeyZ(snap.doors.filter((d) => doorRooms(d, group).length).map((d) => d.xyzMm[2]), group[0]?.baseElevationMm));
  }
  const z = storeyZ(snap.doors.filter((d) => doorRooms(d, [room]).length).map((d) => d.xyzMm[2]), room.baseElevationMm)
    ?? cache.get(groupKey)
    ?? storeyZ((snap.furniture ?? []).filter((f) => f.roomKey === room.key || pointInPolygonLoose(p2(f.xyzMm), room)).map((f) => f.bboxMinMm[2]), room.baseElevationMm)
    ?? room.baseElevationMm;
  if (z === undefined || !snap.levels.length) return room.level;
  if (snap.levels.some((l) => l.name === room.level && Math.abs(l.elevationMm - z) <= 1500)) return room.level;
  const best = [...snap.levels].sort((a, b) => Math.abs(a.elevationMm - z) - Math.abs(b.elevationMm - z))[0];
  return Math.abs(best.elevationMm - z) <= 1500 ? best.name : room.level;
}

/** Rooms a door opens into: the model's room keys when they match, else the rooms just inside each face of its wall. */
export function doorRooms(d: SnapshotDoor, rooms: SnapshotRoom[]): SnapshotRoom[] {
  const dp = p2(d.xyzMm);
  const off = (d.wallThicknessMm ?? 200) / 2 + 60;
  const fx = d.facing?.[0] ?? 0, fy = d.facing?.[1] ?? 0;
  const probes: Pt2[] = [dp, [dp[0] + fx * off, dp[1] + fy * off], [dp[0] - fx * off, dp[1] - fy * off]];
  return rooms.filter((r) => d.fromRoomKey === r.key || d.toRoomKey === r.key || probes.some((q) => pointInPolygonLoose(q, r)));
}

function selectRooms(snap: ModelSnapshot, sel: UnitSelector): SnapshotRoom[] {
  let rooms = dedupeRooms(snap.rooms.filter((r) => r.kind === "Room" && r.boundaryMm && r.boundaryMm.length >= 3));
  if (sel.roomKeys?.length) rooms = rooms.filter((r) => sel.roomKeys!.includes(r.key));
  if (sel.roomFilter) { const f = sel.roomFilter.toLowerCase(); rooms = rooms.filter((r) => `${r.number} ${r.name} ${r.key}`.toLowerCase().includes(f)); }
  if (sel.levelName) { const f = sel.levelName.toLowerCase(); rooms = rooms.filter((r) => (roomHostLevel(snap, r) ?? r.level ?? "").toLowerCase().includes(f)); }
  return rooms;
}

interface WallSeg { a: Pt2; b: Pt2; dir: Pt2; inward: Pt2; length: number; thickness?: number; wallType?: string; wallId?: number; backing?: { thickness?: number; wallType?: string } }

/** Room boundary -> wall segments with the normal pointing into the room. */
export function roomWalls(room: SnapshotRoom, walls: SnapshotWall[] = [], minThicknessMm = 70): WallSeg[] {
  const poly = room.boundaryMm!.map(p2);
  // signed area: positive = counter-clockwise, then the left of each edge is inside
  let area = 0;
  for (let i = 0; i < poly.length; i++) { const [x1, y1] = poly[i]; const [x2, y2] = poly[(i + 1) % poly.length]; area += x1 * y2 - x2 * y1; }
  const ccw = area > 0;
  const segs: WallSeg[] = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const length = len(sub(b, a));
    if (length < 50) continue;
    const dir = unitVec(sub(b, a));
    const l = leftOf(dir);
    const inward: Pt2 = ccw ? l : [-l[0], -l[1]];
    const seg: WallSeg = { a, b, dir, inward, length };
    // Match a model wall: centre line parallel and within half a thickness + tolerance.
    const mid: Pt2 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    let best: { w: SnapshotWall; d: number } | undefined;
    for (const w of walls) {
      const wa = p2(w.startMm), wb = p2(w.endMm);
      const wd = unitVec(sub(wb, wa));
      if (Math.abs(dot(wd, dir)) < 0.97) continue;
      const d = Math.abs(dot(sub(mid, wa), leftOf(wd)));
      if (d <= (w.thicknessMm ?? 0) / 2 + 60 && (!best || d < best.d)) best = { w, d };
    }
    if (best) {
      seg.thickness = best.w.thicknessMm; seg.wallType = best.w.type; seg.wallId = best.w.id;
      // A thin finish layer (plaster, dry lining) in front of a real wall is a fine host: look for a backing wall behind it.
      if ((best.w.thicknessMm ?? 0) < minThicknessMm) {
        for (const w of walls) {
          if (w === best.w || (w.thicknessMm ?? 0) < minThicknessMm) continue;
          const wa = p2(w.startMm), wb = p2(w.endMm);
          const wd = unitVec(sub(wb, wa));
          if (Math.abs(dot(wd, dir)) < 0.97) continue;
          const behind = -dot(sub([(wa[0] + wb[0]) / 2, (wa[1] + wb[1]) / 2], mid), inward); // distance outward from the room
          const overlap = dot(sub(wa, mid), dir) < length / 2 && dot(sub(wb, mid), dir) > -length / 2 || dot(sub(wb, mid), dir) < length / 2 && dot(sub(wa, mid), dir) > -length / 2;
          if (behind > 0 && behind < 400 && overlap) { seg.backing = { thickness: w.thicknessMm, wallType: w.type }; break; }
        }
      }
    }
    segs.push(seg);
  }
  return segs;
}

function nearestWall(p: Pt2, segs: WallSeg[]): { seg: WallSeg; index: number; along: number; dist: number } | undefined {
  let best: { seg: WallSeg; index: number; along: number; dist: number } | undefined;
  segs.forEach((seg, index) => {
    const t = Math.max(0, Math.min(seg.length, dot(sub(p, seg.a), seg.dir)));
    const q: Pt2 = [seg.a[0] + seg.dir[0] * t, seg.a[1] + seg.dir[1] * t];
    const dist = len(sub(p, q));
    if (!best || dist < best.dist) best = { seg, index, along: t, dist };
  });
  return best;
}

function roomOf(p: Pt2, rooms: SnapshotRoom[]): SnapshotRoom | undefined {
  return rooms.find((r) => pointInPolygon(p as P2, r.boundaryMm!.map(p2) as P2[]));
}

/** Nearest room whose boundary is within maxMm of the point (a device inside a wall belongs to the room it faces). */
function nearestRoom(p: Pt2, rooms: SnapshotRoom[], maxMm: number): SnapshotRoom | undefined {
  let best: { r: SnapshotRoom; d: number } | undefined;
  for (const r of rooms) {
    const d = distToPolygon(p, r.boundaryMm!.map(p2));
    if (d <= maxMm && (!best || d < best.d)) best = { r, d };
  }
  return best?.r;
}

export interface BuiltUnit { unit: Unit; rooms: SnapshotRoom[]; roomTypes: Record<string, string>; levelName?: string; warnings: string[] }

/** Build one unit (apartment or room) from a snapshot. */
export function buildUnit(snap: ModelSnapshot, sel: UnitSelector, cfg: OfficeConfig): BuiltUnit {
  const rooms = selectRooms(snap, sel);
  if (!rooms.length) throw new Error("No rooms with boundaries match the selector. Rooms need a closed boundary in the snapshot.");
  const warnings: string[] = [];
  // Floor elevation. Linked rooms carry the architect's level names and elevations ("09" at 9140 where the host says
  // "02" at 7580), so never trust the name: the floor is where the apartment's doors (and furniture) stand in host
  // coordinates; the host level is the one nearest that elevation.
  const refZ = rooms[0].baseElevationMm;
  const doorZ = storeyZ(snap.doors.filter((d) => doorRooms(d, rooms).length).map((d) => d.xyzMm[2]), refZ);
  const furnZ = storeyZ((snap.furniture ?? []).filter((f) => f.roomKey ? rooms.some((r) => r.key === f.roomKey) : roomOf(p2(f.xyzMm), rooms)).map((f) => f.bboxMinMm[2]), refZ);
  const floorZ = doorZ ?? furnZ ?? rooms[0].baseElevationMm;
  let level = floorZ === undefined ? undefined : [...snap.levels].sort((a, b) => Math.abs(a.elevationMm - floorZ) - Math.abs(b.elevationMm - floorZ))[0];
  if (level && floorZ !== undefined && Math.abs(level.elevationMm - floorZ) > 1500) level = undefined;
  if (!level) level = snap.levels.find((l) => l.name === rooms[0].level);
  const levelName = level?.name ?? rooms[0].level;
  const baseZ = level?.elevationMm ?? floorZ ?? 0;
  // This unit's storey runs from its floor to the next level up; doors, windows, furniture and devices outside it
  // belong to another floor with the same plan.
  const nextZ = Math.min(...snap.levels.map((l) => l.elevationMm).filter((z) => z > baseZ + 1000));
  const inStorey = (z: number) => z >= baseZ - 500 && z < nextZ - 50;
  if (level && level.name !== rooms[0].level) warnings.push(`rooms carry level "${rooms[0].level}" (link); floor at ${Math.round(floorZ ?? baseZ)} mm → host level "${level.name}" (${level.elevationMm})`);
  const features: Feature[] = [];
  const parents: Record<string, string> = {};
  const roomTypes: Record<string, string> = {};
  const wallsByRoom = new Map<string, WallSeg[]>();

  for (const r of rooms) {
    const type = roomTypeId(r.name, cfg);
    parents[r.key] = type; roomTypes[r.key] = type;
    if (type === "other") warnings.push(`room ${r.number} "${r.name}" has no known type`);
    const segs = roomWalls(r, snap.walls ?? []);
    wallsByRoom.set(r.key, segs);
    const cx = r.centerMm ? r.centerMm[0] : r.boundaryMm!.reduce((s, p) => s + p[0], 0) / r.boundaryMm!.length;
    const cy = r.centerMm ? r.centerMm[1] : r.boundaryMm!.reduce((s, p) => s + p[1], 0) / r.boundaryMm!.length;
    features.push({ id: `room:${r.key}`, kind: "room", parent: r.key, parentType: type, point: [cx, cy, baseZ], meta: { areaM2: r.areaM2, heightMm: r.heightMm, polygon: r.boundaryMm!.map(p2) } });
    segs.forEach((s, i) => {
      const tags: string[] = [];
      const isNonClean = (t?: string) => !!t && cfg.hosting.nonCleanWallKeywords.some((k) => t.toLowerCase().includes(k.toLowerCase()));
      const thin = s.thickness !== undefined && s.thickness < cfg.hosting.minWallThickness && !(s.backing && !isNonClean(s.backing.wallType));
      if (thin || isNonClean(s.wallType)) tags.push("non-clean");
      if (s.backing) tags.push("finish-layer");
      features.push({ id: `wall:${r.key}:${i}`, kind: "wall", parent: r.key, parentType: type, point: [s.a[0], s.a[1], baseZ], dir: s.dir, normal: s.inward,
        length: s.length, tags, meta: { thicknessMm: s.thickness, wallType: s.wallType, wallId: s.wallId, backingMm: s.backing?.thickness, backingType: s.backing?.wallType } });
    });
  }

  // doors: anchored on the wall they sit in, tagged with the handle side as seen from inside the room
  for (const d of dedupeDoors(snap.doors)) {
    if (!inStorey(d.xyzMm[2])) continue;
    const dp = p2(d.xyzMm);
    for (const r of doorRooms(d, rooms)) {
      const nw = nearestWall(dp, wallsByRoom.get(r.key)!);
      if (!nw || nw.dist > 400) continue;
      const seg = nw.seg;
      const along = unitVec(p2(d.alongWall ?? [seg.dir[0], seg.dir[1]]));
      const sameDir = dot(along, seg.dir) >= 0;
      // door start = hinge side in Revit's along-wall convention; handle side is the opposite end
      const half = (d.widthMm || 900) / 2;
      const hinge: Pt2 = [dp[0] - along[0] * half, dp[1] - along[1] * half];
      const handle: Pt2 = [dp[0] + along[0] * half, dp[1] + along[1] * half];
      features.push({ id: `door:${d.id}:${r.key}`, kind: "door", parent: r.key, parentType: parents[r.key], point: [dp[0], dp[1], baseZ], dir: seg.dir, normal: seg.inward,
        length: d.widthMm, anchorAt: "center", tags: [sameDir ? "handle:right" : "handle:left", "opening"], meta: { widthMm: d.widthMm, hinge, handle, wallIndex: nw.index } });
    }
  }
  for (const w of snap.windows ?? []) {
    if (!inStorey(w.xyzMm[2])) continue;
    const wp = p2(w.xyzMm);
    for (const r of rooms) {
      const nw = nearestWall(wp, wallsByRoom.get(r.key)!);
      if (!nw || nw.dist > 400) continue;
      if (w.roomKeys?.length && !w.roomKeys.includes(r.key)) continue;
      features.push({ id: `window:${w.id}:${r.key}`, kind: "window", parent: r.key, parentType: parents[r.key], point: [wp[0], wp[1], baseZ + w.sillMm], dir: nw.seg.dir,
        normal: nw.seg.inward, length: w.widthMm, anchorAt: "center", zRange: [baseZ + w.sillMm, baseZ + w.headMm], tags: ["opening"], meta: { widthMm: w.widthMm, sillMm: w.sillMm, wallIndex: nw.index } });
    }
  }
  // furniture and fixtures -> anchors with the wall they stand against
  const seen: { kind: string; c: Pt2 }[] = [];
  for (const f of snap.furniture ?? []) {
    const a = anchorKind(`${f.family ?? ""} ${f.type ?? ""}`, cfg);
    if (!a || !inStorey(f.bboxMinMm[2])) continue;
    const c = p2(f.xyzMm);
    const r = (f.roomKey && rooms.find((x) => x.key === f.roomKey)) || roomOf(c, rooms) || roomOf(bboxCenter(f), rooms);
    if (!r) continue;
    // Architect models often hold the same piece twice (design options, nested shared families, copies): one anchor per spot.
    const bc0 = bboxCenter(f);
    if (seen.some((s) => s.kind === a.kind && Math.hypot(s.c[0] - bc0[0], s.c[1] - bc0[1]) < 80)) { warnings.push(`duplicate ${a.kind} ${f.id} skipped`); continue; }
    seen.push({ kind: a.kind, c: bc0 });
    const segs = wallsByRoom.get(r.key)!;
    const bc = bboxCenter(f);
    const nw = nearestWall(bc, segs);
    const tags: string[] = [];
    if (a.blocksWall) tags.push("blocks-wall");
    if (a.wet) tags.push("wet");
    const zr: [number, number] = a.blockHeight ? [baseZ + a.blockHeight[0], baseZ + a.blockHeight[1]] : [f.bboxMinMm[2], f.bboxMaxMm[2]];
    // Frame: along the wall it stands against (so "left/right of the bed" is stable), normal into the room.
    const feat: Feature = { id: `${a.kind}:${f.id}`, kind: a.kind, parent: r.key, parentType: parents[r.key], point: [bc[0], bc[1], baseZ], tags, zRange: zr, anchorAt: "center",
      meta: { family: f.family, type: f.type, bboxMin: f.bboxMinMm, bboxMax: f.bboxMaxMm, wallIndex: nw?.index, wallDistMm: nw ? Math.round(nw.dist) : undefined } };
    if (nw) { feat.dir = nw.seg.dir; feat.normal = nw.seg.inward; feat.length = footprintAlong(f, nw.seg); }
    features.push(feat);
  }

  // the engineer's devices
  const designed: Designed[] = [];
  let belowFloor = 0, aboveFloor = 0;
  for (const e of snap.elements) {
    if (!e.xyzMm) continue;
    const ep = p2(e.xyzMm);
    // Wall devices sit inside the wall thickness, outside every room polygon (pilot floor 02: 341 of 655 points). Fall back
    // to the nearest room within a wall thickness; Revit puts the location point on the host face, so the nearest wins.
    let inWall = false;
    let r = (e.roomKey && rooms.find((x) => x.key === e.roomKey)) || roomOf(ep, rooms);
    if (!r) { r = nearestRoom(ep, rooms, cfg.hosting.wallAssignMaxMm ?? 400); inWall = !!r; }
    if (!r) continue;
    const z = e.xyzMm[2];
    // Which floor: the device's own level when the snapshot names one (a ceiling light's origin can sit above the next
    // level: Tpz TIKTOK at 3838 mm on a 0 / 3000 building), else its height.
    const fz = snap.levels.find((l) => l.name === e.level)?.elevationMm ?? z;
    // Below this unit's floor: the device belongs to another floor (seen on real models at -350 / -5000); learning it would copy it into the wrong floor.
    if (fz < baseZ - 50) { belowFloor++; continue; }
    if (fz >= nextZ - 50) { aboveFloor++; continue; }
    const nw = nearestWall(ep, wallsByRoom.get(r.key)!);
    const onWall = inWall || (nw && nw.dist <= 250);
    const host = e.hostCategory?.toLowerCase().includes("ceiling") || (!onWall && z - baseZ > 2000) ? "ceiling" : onWall ? "wall" : "level";
    // The engineer put it inside a blocking footprint on purpose (appliance socket behind the counter / fridge): remember that.
    const behindAppliance = features.some((f) => f.parent === r.key && f.tags?.includes("blocks-wall") && inFootprint([ep[0], ep[1], z], f));
    designed.push({ id: String(e.id), role: roleOf(e), parent: r.key, point: [ep[0], ep[1], z], host,
      props: { category: e.category, builtInCategory: e.builtInCategory, familyName: e.family, typeName: e.type, typeId: e.typeId, behindAppliance: behindAppliance || undefined,
        comments: e.parameters?.Comments?.trim() || undefined } });
  }
  if (belowFloor) warnings.push(`${belowFloor} designed device(s) below the unit floor were ignored (they belong to another floor)`);
  if (aboveFloor) warnings.push(`${aboveFloor} designed device(s) at or above the next level were ignored (they belong to another floor)`);
  // stable parent order: by type, then largest area first, then position
  const parentOrder = [...rooms].sort((a, b) => roomTypes[a.key].localeCompare(roomTypes[b.key]) || b.areaM2 - a.areaM2 || (a.centerMm?.[0] ?? 0) - (b.centerMm?.[0] ?? 0) || (a.centerMm?.[1] ?? 0) - (b.centerMm?.[1] ?? 0)).map((r) => r.key);

  const unit: Unit = { id: sel.id ?? (sel.roomFilter || sel.levelName || rooms.map((r) => r.number).join(",")), type: rooms.length > 1 ? "apartment" : "room",
    baseZ, origin: [0, 0], mirrored: sel.mirrored, features, designed, parents, parentOrder, meta: { levelName, roomCount: rooms.length, floorZ } };
  return { unit, rooms, roomTypes, levelName, warnings };
}

function bboxCenter(f: SnapshotFurniture): Pt2 { return [(f.bboxMinMm[0] + f.bboxMaxMm[0]) / 2, (f.bboxMinMm[1] + f.bboxMaxMm[1]) / 2]; }
function footprintAlong(f: SnapshotFurniture, seg: WallSeg): number {
  const dx = f.bboxMaxMm[0] - f.bboxMinMm[0], dy = f.bboxMaxMm[1] - f.bboxMinMm[1];
  return Math.abs(dx * seg.dir[0]) + Math.abs(dy * seg.dir[1]);
}
function pointInPolygonLoose(p: Pt2, r: SnapshotRoom): boolean { return pointInPolygon(p as P2, r.boundaryMm!.map(p2) as P2[]); }

// ---- constraints (the hosting rules) ----

/** Half-length interval of a segment feature around its point, along its dir. */
function interval(f: Feature): [number, number] {
  const half = (f.length ?? 0) / 2;
  return [-half, half];
}
function alongAcross(p: Pt2, f: Feature): { along: number; across: number } {
  const d = sub(p, [f.point[0], f.point[1]]);
  return { along: dot(d, f.dir!), across: dot(d, f.normal ?? leftOf(f.dir!)) };
}
function sameWall(c: Feature, f: Feature): boolean {
  return c.meta?.wallIndex !== undefined && f.meta?.wallIndex !== undefined && c.meta.wallIndex === f.meta.wallIndex;
}

/** True when a point lies within a blocking feature's plan footprint (± tolerance) and its blocking height range. */
function inFootprint(p: Pt3, f: Feature): boolean {
  if (!f.dir) return false;
  const { along, across } = alongAcross([p[0], p[1]], f);
  const [lo, hi] = interval(f);
  const bmin = f.meta?.bboxMin as number[] | undefined, bmax = f.meta?.bboxMax as number[] | undefined;
  const depth = bmin && bmax ? Math.min(Math.abs(bmax[0] - bmin[0]), Math.abs(bmax[1] - bmin[1])) : 600;
  const inPlan = along >= lo - 50 && along <= hi + 50 && Math.abs(across) <= depth / 2 + 150;
  const inHeight = !f.zRange || (p[2] >= f.zRange[0] - 50 && p[2] <= f.zRange[1] + 50);
  return inPlan && inHeight;
}

function distToPolygon(p: Pt2, poly: Pt2[]): number {
  let best = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const ab = sub(b, a), l = len(ab);
    const t = l ? Math.max(0, Math.min(1, dot(sub(p, a), ab) / (l * l))) : 0;
    best = Math.min(best, len(sub(p, [a[0] + ab[0] * t, a[1] + ab[1] * t])));
  }
  return best;
}

/** Door head + a little: devices above it are on solid wall (a socket over the door). */
const DOOR_HEAD_MM = 2150;
/** Roles that belong on a wall: one of these standing free in the room above this height is floating (review 2026-11-18: a socket 480 mm off the wall, in a mamad door swing). */
const WALL_ROLES = ["socket", "socket_3ph", "switch", "shutter", "data", "tv", "bell", "ac", "panel"];
const FLOOR_BOX_MAX_MM = 300;
/** Top of the bathroom wet zones (IEC 60364-7-701). */
const WET_ZONE_TOP_MM = 2250;

export function hostingConstraints(cfg: OfficeConfig, existing: Pt3[] = []): Constraint[] {
  const h = cfg.hosting;
  // Wall rules apply to wall-mounted devices only: ceiling and floor/level devices (detectors, luminaires) never need a wall.
  const wallDevice = (c: Candidate) => c.host === "wall" || (c.host === undefined && !["light", "emergency", "fire"].includes(c.role));
  return [
    // 0. inside the parent room (wall devices sit on its boundary, so allow a small margin)
    (c, u) => {
      const room = u.features.find((f) => f.kind === "room" && f.parent === c.parent);
      const poly = room?.meta?.polygon as Pt2[] | undefined;
      if (!poly || poly.length < 3) return { ok: true };
      const p: Pt2 = [c.point[0], c.point[1]];
      if (pointInPolygon(p as P2, poly as P2[]) || distToPolygon(p, poly) <= Math.max(150, h.wallAssignMaxMm ?? 400)) return { ok: true };
      return { ok: false, check: "room", reason: `outside room ${c.parent}` };
    },
    // 0b. a wall-type device standing free in the room (floor boxes stay low; anything higher has lost its wall)
    (c, u) => {
      if (c.host !== "level" || !WALL_ROLES.includes(c.role) || c.point[2] - u.baseZ <= FLOOR_BOX_MAX_MM) return { ok: true };
      const room = u.features.find((f) => f.kind === "room" && f.parent === c.parent);
      const poly = room?.meta?.polygon as Pt2[] | undefined;
      const d = poly ? Math.round(distToPolygon([c.point[0], c.point[1]], poly)) : undefined;
      return { ok: false, check: "floating", reason: `${c.role} at ${Math.round(c.point[2] - u.baseZ)} mm is not on a wall${d !== undefined ? ` (${d} mm from the room edge)` : ""}` };
    },
    // 1. non-clean host wall
    (c, u) => {
      if (!wallDevice(c)) return { ok: true };
      const wall = hostWall(c, u);
      if (!wall) return { ok: false, check: "wall", reason: "no wall within 300 mm of the point" };
      if (wall.tags?.includes("non-clean")) return { ok: false, check: "wall", reason: `wall ${wall.id} is non-clean (${wall.meta?.wallType ?? "thin"})` };
      return { ok: true };
    },
    // 2. behind furniture that blocks the wall, at that furniture's height range (unless the engineer meant it: appliance socket)
    (c, u) => {
      if (!wallDevice(c)) return { ok: true };
      for (const f of u.features) {
        if (f.parent !== c.parent || !f.tags?.includes("blocks-wall") || !f.dir) continue;
        if (c.props?.behindAppliance) continue; // the engineer's own point sat inside such a footprint on purpose
        if (inFootprint(c.point, f)) return { ok: false, check: "behind-furniture", reason: `behind ${f.kind} ${f.id}` };
      }
      return { ok: true };
    },
    // 3. door frame / leaf and window openings; the door swing applies to every device below the ceiling, on a wall or not
    (c, u) => {
      if (c.host === "ceiling") return { ok: true };
      const onWall = wallDevice(c);
      const p: Pt2 = [c.point[0], c.point[1]];
      const wall = onWall ? hostWall(c, u) : undefined;
      for (const f of u.features) {
        if (f.parent !== c.parent || !f.tags?.includes("opening") || !f.dir) continue;
        if (!onWall && f.kind !== "door") continue;
        // Above the door head the opening is solid wall: the bathroom heater socket sits over the door on purpose (engineer review 2026-11-10).
        if (f.kind === "door" && c.point[2] - u.baseZ > DOOR_HEAD_MM) continue;
        if (wall && f.meta?.wallIndex !== undefined && wall.meta?.wallIndex !== undefined && f.meta.wallIndex !== wall.meta.wallIndex) continue;
        const { along, across } = alongAcross(p, f);
        const [lo, hi] = interval(f);
        const clear = f.kind === "door" ? (c.role === "switch" ? h.clearFromDoorFrame : h.clearFromDoorFrame) : h.clearFromWindow;
        if (onWall && Math.abs(across) <= 300 && along > lo - clear && along < hi + clear) {
          if (f.kind === "window" && f.zRange && (c.point[2] < f.zRange[0] - 50 || c.point[2] > f.zRange[1] + 50)) continue; // below the sill or above the head is solid wall (shutter motor sockets)
          return { ok: false, check: "opening", reason: `inside ${f.kind} ${f.id} ± ${clear} mm` };
        }
        if (f.kind === "door" && across > 0 && across <= (f.length ?? 900) && along > lo && along < hi && c.point[2] - u.baseZ < 2100)
          return { ok: false, check: "door-swing", reason: `in the swing of door ${f.id}` };
      }
      return { ok: true };
    },
    // 4. wet zones
    (c, u) => {
      if (!["socket", "socket_3ph", "data", "tv"].includes(c.role)) return { ok: true };
      if (c.point[2] - u.baseZ >= WET_ZONE_TOP_MM) return { ok: true }; // wet zones 0-2 end at 2250 mm above the floor
      const p: Pt2 = [c.point[0], c.point[1]];
      for (const f of u.features) {
        if (f.parent !== c.parent || !f.tags?.includes("wet")) continue;
        const bmin = f.meta?.bboxMin as number[] | undefined, bmax = f.meta?.bboxMax as number[] | undefined;
        const d = bmin && bmax ? distToBox(p, bmin, bmax) : len(sub(p, [f.point[0], f.point[1]]));
        if (d < h.wetZones.socketMinFromShowerEdge) return { ok: false, check: "wet-zone", reason: `${Math.round(d)} mm from ${f.kind} (< ${h.wetZones.socketMinFromShowerEdge})` };
        if (d < h.wetZones.socketMinFromShowerEdge + 600 && c.heightMm < h.wetZones.socketMinHeightZone2)
          return { ok: false, check: "wet-zone", reason: `zone 2 of ${f.kind}: height ${c.heightMm} < ${h.wetZones.socketMinHeightZone2}` };
      }
      return { ok: true };
    },
    // 5. collisions with existing devices (and with what this run already placed: the caller appends)
    (c) => {
      for (const e of existing) {
        if (Math.hypot(e[0] - c.point[0], e[1] - c.point[1], e[2] - c.point[2]) < h.clearBetweenDevices)
          return { ok: false, check: "collision", reason: `${h.clearBetweenDevices} mm from an existing device` };
      }
      return { ok: true };
    },
  ];
}

function hostWall(c: { point: Pt3; parent: string }, u: Unit): Feature | undefined {
  const p: Pt2 = [c.point[0], c.point[1]];
  let best: { f: Feature; d: number } | undefined;
  for (const f of u.features) {
    if (f.kind !== "wall" || f.parent !== c.parent || !f.dir) continue;
    const t = Math.max(0, Math.min(f.length ?? 0, dot(sub(p, [f.point[0], f.point[1]]), f.dir)));
    const q: Pt2 = [f.point[0] + f.dir[0] * t, f.point[1] + f.dir[1] * t];
    const d = len(sub(p, q));
    if (!best || d < best.d) best = { f, d };
  }
  return best && best.d <= 300 ? best.f : undefined;
}
export interface Violation { id: string; role: string; room: string; roomType: string; check: string; reason: string; point: Pt3; comments?: string }

/**
 * Runs the hosting checks on devices ALREADY in the model (whatever placed them: replicate, a copy between floors, a person).
 * Every failing check is listed, not just the first. `only` narrows which devices are judged; all of them still count as neighbours.
 */
export function auditUnit(b: BuiltUnit, cfg: OfficeConfig, only?: (d: Designed) => boolean): Violation[] {
  const out: Violation[] = [];
  for (const d of b.unit.designed) {
    if (only && !only(d)) continue;
    const others = b.unit.designed.filter((x) => x !== d).map((x) => x.point);
    const c: Candidate = { ruleId: "audit", role: d.role, parent: d.parent, feature: b.unit.features[0], point: d.point, heightMm: d.point[2] - b.unit.baseZ, host: d.host, props: d.props };
    for (const k of hostingConstraints(cfg, others)) {
      const v = k(c, b.unit);
      if (!v.ok) out.push({ id: d.id, role: d.role, room: d.parent, roomType: b.roomTypes[d.parent], check: v.check, reason: v.reason,
        point: d.point.map((n) => Math.round(n)) as Pt3, comments: d.props?.comments as string | undefined });
    }
  }
  return out;
}

function distToBox(p: Pt2, min: number[], max: number[]): number {
  const dx = Math.max(min[0] - p[0], 0, p[0] - max[0]);
  const dy = Math.max(min[1] - p[1], 0, p[1] - max[1]);
  return Math.hypot(dx, dy);
}

// ---- output ----

export interface RoomPlacement {
  name: string;
  role: string;
  roomKey: string;
  category: string;
  typeId?: number;
  familyName?: string;
  typeName?: string;
  location: { x: number; y: number; z: number };
  hostMode: "ceiling" | "wall" | "level";
  levelName?: string;
  scheduleLevel?: string;
  /** Set after placement (the template device's Comments ride along here). */
  parameters?: Record<string, string>;
  /** Appended to the parameter's current value with " | " (provenance tags never erase the designer's text). */
  appendParameters?: Record<string, string>;
  workset?: string;
}

/** Engine output -> placements in the shape apply_electrical_design / place_electrical_element expect. */
export function toPlacements(placed: Placed[], levelName: string | undefined, unitId: string): RoomPlacement[] {
  return placed
    .filter((p) => p.status !== "dropped" && p.point)
    .map((p, i) => ({
      name: `${unitId} ${p.parent} ${p.ruleId} #${i + 1}`,
      role: p.role,
      roomKey: p.parent,
      category: String(p.props?.category ?? categoryForRole(p.role)),
      typeId: p.props?.typeId as number | undefined,
      familyName: p.props?.familyName as string | undefined,
      typeName: p.props?.typeName as string | undefined,
      location: { x: p.point![0], y: p.point![1], z: p.point![2] },
      hostMode: p.host === "ceiling" ? "ceiling" : p.host === "level" ? "level" : "wall",
      levelName,
      scheduleLevel: levelName,
      ...(p.props?.comments ? { parameters: { Comments: String(p.props.comments) } } : {}),
    }));
}

function categoryForRole(role: string): string {
  switch (role) {
    case "light": case "emergency": return "Lighting Fixtures";
    case "switch": case "shutter": return "Lighting Devices";
    case "panel": return "Electrical Equipment";
    case "data": case "tv": return "Data Devices";
    default: return "Electrical Fixtures";
  }
}

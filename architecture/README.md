# Architecture prototype: brief → plan → model → electrical

Status: prototype. The scripts below compile against the Revit 2025 API, but none of them has been run in Revit yet.

## Idea

Claude does not draw in Revit step by step. It writes a **plan file** (JSON): levels, outline, grids, unit types
(walls, doors, windows, rooms, furniture in the unit's own coordinates) and where each unit sits, mirrored or not.
One script turns the plan into a new Revit project. The engineer reviews the plan (and the model), Claude edits the
plan, and the model is rebuilt. The electrical design (design-by-example / rules) then runs on the rooms and furniture.

Engineer's brief (Hebrew) → Claude proposes 2-3 plans → engineer picks/edits → `build-from-plan.cs` → electrical tools.

## Files

| File | What it does |
| --- | --- |
| `plans/test-building.plan.json` | The test building: 3 floors and a roof, 4 mirrored 3-room apartments per floor, a corridor |
| `build-from-plan.cs` | Builds a new project in the background from a plan and saves it. The active model is not touched |
| `list-families.cs` | Lists the furniture/fixture/door/window families of a sample model, to fill the plan's `catalog` |
| `extract-families.cs` | Saves the named families from a sample model as .rfa files into `familiesDir` (one-time step) |

All three are bodies for `send_code_to_revit` with `transactionMode: "none"`; the file paths are passed in `parameters`.

## Rebuild the test model

1. Revit 2025 is open with any document. The MCP add-in is running and `send_code_to_revit` is enabled.
2. Run `list-families.cs` once with `["C:\\Users\\saher\\Documents\\TopazRevitDemo\\Snowdon Towers Sample Architectural.rvt", "C:\\Topaz\\test-models\\snowdon-families.json"]`. Fill `catalog` in the plan from the result.
3. Run `extract-families.cs` once with `[<Snowdon path>, "C:\\Topaz\\test-models\\families", <family names...>]`.
4. Run `build-from-plan.cs` with `["<repo>\\architecture\\plans\\test-building.plan.json", "C:\\Topaz\\test-models\\TopazTestBuilding.rvt"]`.
   The result, and `TopazTestBuilding.log` next to the model, list what was built and what was skipped.
5. Treat the saved model as a master: copy it before every test.

## Limits (prototype)

- Walls, rooms and openings are straight-line and orthogonal only. There are no stairs, elevators, shafts, balconies or ceilings.
- Furniture orientation depends on each family's `facing0` in the catalog. Check a plan view after the first build.
- `send_code_to_revit` gives up after 60 s, but Revit keeps going. If the call times out, read the .log.
- The next step is a proper MCP tool (`build_from_plan`) with a JSON schema and validation (rooms closed, doors on walls), so the plan is checked before Revit is touched.

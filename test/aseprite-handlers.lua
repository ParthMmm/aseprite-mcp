-- Runs inside `aseprite -b`. Params: ext (extension dir), dir (scratch dir), out (result JSON path).
-- aseprite.test.ts drives it and turns every case into a Node subtest.

local ext, dir = app.params.ext, app.params.dir
local function module(name) return dofile(app.fs.joinPath(ext, name .. ".lua")) end
local H, wire, sha256 = module("handlers"), module("plugin"), module("sha256")

local function call(cmd, args, blobs)
  return H.handle(cmd, args or {}, blobs or {})
end

local function check(cond, msg)
  if not cond then error(msg, 2) end
end

local function same(a, b, where)
  where = where or "value"
  if type(a) ~= "table" or type(b) ~= "table" then
    check(a == b, where .. ": " .. tostring(a) .. " ~= " .. tostring(b))
    return
  end
  for k, v in pairs(a) do same(v, b[k], where .. "." .. tostring(k)) end
  for k in pairs(b) do check(a[k] ~= nil, where .. "." .. tostring(k) .. " only on the right") end
end

-- Without the change number, which an undo does not bring back.
local function snap(ref)
  local result, blobs = call("snapshot", { sprite = ref })
  result.sprite.change = nil
  return { result = result, blobs = blobs }
end

local function celBytes(s, layer, frame)
  for _, c in ipairs(s.result.cels) do
    if c.layer == layer and c.frame == frame then return s.blobs[c.blob + 1] end
  end
end

local function rgbaCanvas(w, h, px)
  local cells = {}
  for i = 1, w * h do cells[i] = "\0\0\0\0" end
  for _, p in ipairs(px) do cells[p[2] * w + p[1] + 1] = string.char(table.unpack(p[3])) end
  return table.concat(cells)
end

local function hexColor(c)
  return string.format("#%02x%02x%02x%02x", c.red, c.green, c.blue, c.alpha)
end

local BLEND_MODE_NAMES = {}
for _, k in ipairs({
  "NORMAL", "MULTIPLY", "SCREEN", "OVERLAY", "DARKEN", "LIGHTEN", "COLOR_DODGE", "COLOR_BURN", "HARD_LIGHT",
  "SOFT_LIGHT", "DIFFERENCE", "EXCLUSION", "HUE", "SATURATION", "COLOR", "LUMINOSITY", "ADDITION", "SUBTRACT",
  "DIVIDE",
}) do
  BLEND_MODE_NAMES[BlendMode[k]] = k:lower()
end

local RED, BLUE = { 255, 0, 0, 255 }, { 0, 0, 255, 255 }

local function failsWith(fn, pattern)
  local passed, problem = pcall(fn)
  check(not passed, "expected an error matching " .. pattern)
  check(tostring(problem):find(pattern, 1, true), "error was: " .. tostring(problem))
end

local cases = {}
local function case(name, fn) cases[#cases + 1] = { name = name, fn = fn } end

case("new rgb sprite snapshot has the documented shape", function()
  local r = call("new_sprite", { width = 4, height = 3, colorMode = "rgb" })
  check(r.sprite == true and r.width == 4 and r.height == 3 and type(r.spriteId) == "number", "new_sprite result")
  local s = snap(r.spriteId)
  check(s.result.sprite.id == r.spriteId and s.result.sprite.colorMode == "rgb", "sprite info")
  check(s.result.sprite.path == nil and s.result.selection == nil, "absent optionals are omitted")
  same(s.result.layers, { { path = "Layer 1", visible = true, opacity = 255, blend = "normal", group = false } }, "layers")
  same(s.result.frames, { { duration = 100 } }, "frames")
  for i, c in ipairs(s.result.cels) do check(#s.blobs[c.blob + 1] == 4 * 3 * 4, "cel " .. i .. " is full-canvas rgba") end
end)

case("commit writes pixels as one trimmed cel", function()
  local id = call("new_sprite", { width = 4, height = 3 }).spriteId
  local base = celBytes(snap(id), "Layer 1", 0)
  local next = rgbaCanvas(4, 3, { { 1, 1, RED }, { 2, 2, BLUE } })
  local r = call("commit", {
    sprite = id, label = "dots", ops = {},
    writes = { { layer = "Layer 1", frame = 0, base = base and 0 or nil, next = base and 1 or 0 } },
  }, base and { base, next } or { next })
  same(r, { applied = true, label = "dots", cels = 1, change = r.change }, "reply")
  check(celBytes(snap(id), "Layer 1", 0) == next, "snapshot returns the written canvas")
  local b = app.activeSprite.layers[1]:cel(1).bounds
  check(b.x == 1 and b.y == 1 and b.width == 2 and b.height == 2, "cel trimmed to content")
end)

case("commit is one undo step and redo restores it", function()
  local id = call("new_sprite", { width = 3, height = 3 }).spriteId
  local before = snap(id)
  local px = rgbaCanvas(3, 3, { { 0, 0, RED } })
  local r = call("commit", {
    sprite = id, label = "many",
    ops = {
      { op = "layer.add", path = "Top" },
      { op = "layer.set", path = "Layer 1", opacity = 128, visible = false },
      { op = "frames.set", count = 2, durations = { 80, 120 } },
      { op = "tag.set", name = "walk", from = 0, to = 1, direction = "pingpong" },
    },
    writes = { { layer = "Top", frame = 0, next = 0 }, { layer = "Top", frame = 1, next = 0 } },
  }, { px })
  check(r.applied, "applied")
  local after = snap(id)
  same(after.result.frames, { { duration = 80 }, { duration = 120 } }, "durations")
  same(after.result.tags, { { name = "walk", from = 0, to = 1, direction = "pingpong", color = "#000000ff" } }, "tags")
  check(celBytes(after, "Top", 1) == px, "second frame written")
  same(call("history", { action = "undo", steps = 1 }),
    { done = "undo", steps = 1, items = { { agent = true, label = "many" } } }, "history reply")
  same(snap(id), before, "one undo restores everything")
  call("history", { action = "redo", steps = 1 })
  same(snap(id), after, "redo restores the commit")
end)

case("commit keeps cel opacity, z-index, user data and links", function()
  local id = call("new_sprite", { width = 4, height = 4 }).spriteId
  local sprite = app.activeSprite
  local layer = sprite.layers[1]
  sprite:newEmptyFrame(2)
  local img = Image(2, 2)
  img:clear(Color { r = 0, g = 0, b = 255, a = 255 })
  local cel = sprite:newCel(layer, 1, img, Point(1, 1))
  cel.opacity, cel.zIndex, cel.data, cel.color = 100, 2, "note", Color { r = 1, g = 2, b = 3, a = 255 }
  app.range.layers = { layer }
  app.range.frames = { sprite.frames[1], sprite.frames[2] }
  app.command.LinkCels()
  check(layer:cel(2).image.id == layer:cel(1).image.id, "setup: frames 1 and 2 are linked")

  local s = snap(id)
  local next = rgbaCanvas(4, 4, { { 0, 0, RED }, { 3, 3, RED } })
  local r = call("commit", {
    sprite = id, label = "paint", ops = {}, writes = { { layer = "Layer 1", frame = 0, base = 0, next = 1 } },
  }, { celBytes(s, "Layer 1", 0), next })
  check(r.applied, "applied")
  local a, b = layer:cel(1), layer:cel(2)
  local kept = { opacity = a.opacity, zIndex = a.zIndex, data = a.data, color = hexColor(a.color) }
  same(kept, { opacity = 100, zIndex = 2, data = "note", color = "#010203ff" }, "cel properties")
  check(b.image.id == a.image.id, "link kept")
  local painted = snap(id)
  check(celBytes(painted, "Layer 1", 1) == next, "linked frame shows the new pixels")
  call("history", { action = "undo", steps = 1 })
  same(snap(id), s, "undo restores both linked frames")
  call("history", { action = "redo", steps = 1 })
  same(snap(id), painted, "redo")

  local mine = rgbaCanvas(4, 4, { { 1, 1, BLUE } })
  r = call("commit", {
    sprite = id, label = "split", ops = {},
    writes = { { layer = "Layer 1", frame = 0, base = 0, next = 0 }, { layer = "Layer 1", frame = 1, base = 0, next = 1 } },
  }, { next, mine })
  check(r.applied, "different pixels per linked frame applied")
  local after = snap(id)
  check(celBytes(after, "Layer 1", 0) == next and celBytes(after, "Layer 1", 1) == mine, "each frame got its own pixels")
  check(layer:cel(2).opacity == 100 and layer:cel(2).zIndex == 2, "unlinked frame keeps its properties")
end)

case("snapshot reports linked cels and clearing one clears every linked frame", function()
  local id = call("new_sprite", { width = 4, height = 4 }).spriteId
  local sprite = app.activeSprite
  local layer = sprite.layers[1]
  sprite:newEmptyFrame(2)
  sprite:newEmptyFrame(3)
  local img = Image(2, 2)
  img:clear(Color { r = 0, g = 0, b = 255, a = 255 })
  sprite:newCel(layer, 2, img, Point(1, 1))
  sprite:newCel(layer, 1, img, Point(0, 0))
  app.range.layers = { layer }
  app.range.frames = { sprite.frames[2], sprite.frames[3] }
  app.command.LinkCels()
  check(layer:cel(3).image.id == layer:cel(2).image.id, "setup: frames 2 and 3 are linked")

  local s = snap(id)
  local links = {}
  for _, c in ipairs(s.result.cels) do links[c.frame] = c.link or "none" end
  same(links, { [0] = "none", [1] = 1, [2] = 1 }, "link per frame")

  local r = call("commit", {
    sprite = id, label = "erase", ops = {}, writes = { { layer = "Layer 1", frame = 1, base = 0, next = nil } },
  }, { celBytes(s, "Layer 1", 1) })
  check(r.applied, "applied")
  check(layer:cel(2) == nil and layer:cel(3) == nil, "both linked cels deleted")
  check(layer:cel(1) ~= nil, "unlinked cel kept")
  call("history", { action = "undo", steps = 1 })
  same(snap(id), s, "undo restores the linked cels")
  check(layer:cel(3).image.id == layer:cel(2).image.id, "undo keeps the link")
end)

case("canvas.resize moves art by the offset in one undo step and trims what leaves the canvas", function()
  local id = call("new_sprite", { width = 4, height = 3 }).spriteId
  call("commit", {
    sprite = id, label = "dots", ops = {}, writes = { { layer = "Layer 1", frame = 0, next = 0 } },
  }, { rgbaCanvas(4, 3, { { 0, 0, RED }, { 3, 2, BLUE } }) })
  local before = snap(id)
  local moved = rgbaCanvas(6, 5, { { 2, 1, RED }, { 5, 3, BLUE } })
  local next = rgbaCanvas(6, 5, { { 0, 0, BLUE }, { 2, 1, RED }, { 5, 3, BLUE } })
  local r = call("commit", {
    sprite = id, label = "grow", ops = { { op = "canvas.resize", width = 6, height = 5, x = 2, y = 1 } },
    writes = { { layer = "Layer 1", frame = 0, base = 0, next = 1 } },
  }, { moved, next })
  check(r.applied, "applied: CAS compares against the moved canvas")
  local after = snap(id)
  check(after.result.sprite.width == 6 and after.result.sprite.height == 5, "canvas is 6x5")
  check(celBytes(after, "Layer 1", 0) == next, "art moved by (2, 1) plus the new pixel")
  call("history", { action = "undo", steps = 1 })
  same(snap(id), before, "one undo restores size and art")
  call("commit", {
    sprite = id, label = "shrink then grow", writes = {},
    ops = { { op = "canvas.resize", width = 2, height = 2, x = 0, y = 0 }, { op = "canvas.resize", width = 4, height = 3, x = 0, y = 0 } },
  })
  check(celBytes(snap(id), "Layer 1", 0) == rgbaCanvas(4, 3, { { 0, 0, RED } }), "pixels cut by the shrink stay gone")
end)

case("CAS conflict changes nothing and returns the current bytes", function()
  local id = call("new_sprite", { width = 2, height = 2 }).spriteId
  local base = celBytes(snap(id), "Layer 1", 0)
  local artist = rgbaCanvas(2, 2, { { 1, 1, BLUE } })
  call("commit", { sprite = id, label = "artist", ops = {}, writes = { { layer = "Layer 1", frame = 0, base = base and 0 or nil, next = base and 1 or 0 } } },
    base and { base, artist } or { artist })
  local before = snap(id)
  local px = rgbaCanvas(2, 2, { { 0, 0, RED } })
  local r = call("commit", { sprite = id, label = "b", ops = {}, writes = { { layer = "Layer 1", frame = 0, base = 0, next = 1 } } }, { artist, px })
  check(r.applied, "setup commit")
  call("history", { action = "undo", steps = 1 })
  same(snap(id), before, "setup undo")
  local stale = rgbaCanvas(2, 2, {})
  local blobs
  r, blobs = call("commit", {
    sprite = id, label = "c",
    ops = { { op = "layer.add", path = "New" } },
    writes = {
      { layer = "Layer 1", frame = 0, base = 0, next = 1 },
      { layer = "New", frame = 0, base = 0, next = 1 },
    },
  }, { stale, px })
  same(r, { applied = false, reason = "conflict", conflicts = { { write = 0, blob = 0 } } }, "reply")
  check(#blobs == 1 and blobs[1] == artist, "reply carries the current bytes")
  same(snap(id), before, "sprite unchanged")
  call("history", { action = "redo", steps = 1 })
  check(celBytes(snap(id), "Layer 1", 0) == px, "redo stack survives a rejected commit")
end)

case("conflict on a missing cel omits the blob index", function()
  local id = call("new_sprite", { width = 2, height = 2 }).spriteId
  call("commit", { sprite = id, label = "add", ops = { { op = "layer.add", path = "Empty" } }, writes = {} })
  local r, blobs = call("commit", {
    sprite = id, label = "x", ops = {}, writes = { { layer = "Empty", frame = 0, base = 0, next = 0 } },
  }, { rgbaCanvas(2, 2, { { 1, 1, RED } }) })
  same(r, { applied = false, reason = "conflict", conflicts = { { write = 0 } } }, "reply")
  check(#blobs == 0, "no blobs")
end)

case("structure error changes nothing", function()
  local id = call("new_sprite", { width = 2, height = 2 }).spriteId
  local before = snap(id)
  local r = call("commit", {
    sprite = id, label = "bad",
    ops = { { op = "layer.add", path = "X" }, { op = "layer.set", path = "Missing", visible = false } },
    writes = {},
  })
  check(r.applied == false and r.reason == "structure" and r.message:find("Missing", 1, true), "structure reply")
  same(snap(id), before, "unchanged after bad op")
  r = call("commit", { sprite = id, label = "bad", ops = {}, writes = { { layer = "Layer 1", frame = 5, next = 0 } } },
    { rgbaCanvas(2, 2, {}) })
  check(r.reason == "structure" and r.message:find("frame 5", 1, true), "missing frame")
  r = call("commit", { sprite = id, label = "bad", ops = { { op = "layer.spin" } }, writes = {} })
  check(r.reason == "structure", "unknown op")
  same(snap(id), before, "unchanged after all")
end)

case("an error mid-commit rolls back the applied ops", function()
  local id = call("new_sprite", { width = 2, height = 2 }).spriteId
  local before = snap(id)
  failsWith(function()
    call("commit", {
      sprite = id, label = "short", ops = { { op = "layer.add", path = "Y" }, { op = "frames.set", count = 3, durations = { 1, 2, 3 } } },
      writes = { { layer = "Y", frame = 0, next = 0 } },
    }, { "abc" })
  end, "Blob 0 has 3 bytes")
  same(snap(id), before, "rolled back")
end)

case("layer ops handle groups, below, rename and remove", function()
  local id = call("new_sprite", { width = 2, height = 2 }).spriteId
  local sprite = app.activeSprite
  local g = sprite:newGroup()
  g.name = "G"
  local r = call("commit", {
    sprite = id, label = "layers",
    ops = {
      { op = "layer.add", path = "G/child" },
      { op = "layer.add", path = "Under", below = "Layer 1" },
      { op = "layer.set", path = "G", rename = "H" },
      { op = "palette.append", colors = { "#11223344", "#556677" } },
    },
    writes = { { layer = "H/child", frame = 0, next = 0 } },
  }, { rgbaCanvas(2, 2, { { 0, 0, BLUE } }) })
  check(r.applied, "applied: " .. tostring(r.message))
  local s = snap(id)
  local paths = {}
  for i, l in ipairs(s.result.layers) do paths[i] = l.path end
  same(paths, { "Under", "Layer 1", "H/child", "H" }, "layer order")
  check(s.result.layers[4].group == true, "group flag")
  local pal = s.result.palette
  check(pal[#pal - 1] == "#11223344" and pal[#pal] == "#556677ff", "palette appended")
  r = call("commit", { sprite = id, label = "rm", ops = { { op = "layer.remove", path = "H" } }, writes = {} })
  check(r.applied, "remove applied")
  paths = {}
  for i, l in ipairs(snap(id).result.layers) do paths[i] = l.path end
  same(paths, { "Under", "Layer 1" }, "group and child removed")
  r = call("commit", { sprite = id, label = "dup", ops = { { op = "layer.add", path = "Under" } }, writes = {} })
  check(r.reason == "structure", "duplicate layer")
end)

local function layerPaths(id)
  local paths = {}
  for i, l in ipairs(snap(id).result.layers) do paths[i] = l.path end
  return paths
end

case("layer.add makes groups and layer.move moves layers into and out of them", function()
  local id = call("new_sprite", { width = 2, height = 2 }).spriteId
  local r = call("commit", {
    sprite = id, label = "groups",
    ops = {
      { op = "layer.add", path = "body", group = true },
      { op = "layer.add", path = "body/arm" },
      { op = "layer.add", path = "body/leg", below = "body/arm" },
      { op = "layer.move", path = "Layer 1", parent = "body", below = "body/leg" },
    },
    writes = { { layer = "body/arm", frame = 0, next = 0 } },
  }, { rgbaCanvas(2, 2, { { 1, 1, RED } }) })
  check(r.applied, "applied: " .. tostring(r.message))
  same(layerPaths(id), { "body/Layer 1", "body/leg", "body/arm", "body" }, "into the group")
  check(snap(id).result.layers[4].group == true, "group flag")

  r = call("commit", {
    sprite = id, label = "out",
    ops = { { op = "layer.move", path = "body/arm", parent = "" }, { op = "layer.set", path = "body", visible = false } },
    writes = {},
  })
  check(r.applied, "move out: " .. tostring(r.message))
  same(layerPaths(id), { "body/Layer 1", "body/leg", "body", "arm" }, "out of the group, on top")
  check(celBytes(snap(id), "arm", 0) == rgbaCanvas(2, 2, { { 1, 1, RED } }), "the cel moved with its layer")

  for _, bad in ipairs({
    { op = { op = "layer.move", path = "body", parent = "body" }, msg = "into itself" },
    { op = { op = "layer.move", path = "arm", parent = "body/leg" }, msg = "is not a group" },
    { op = { op = "layer.move", path = "arm", parent = "", below = "body/leg" }, msg = "is not inside" },
    { op = { op = "layer.set", path = "body", opacity = 10 }, msg = "has no opacity" },
    { op = { op = "layer.add", path = "nope/x" }, msg = "does not exist" },
  }) do
    r = call("commit", { sprite = id, label = "bad", ops = { bad.op }, writes = {} })
    check(r.reason == "structure" and r.message:find(bad.msg, 1, true), bad.msg .. ": " .. tostring(r.message))
  end
end)

case("frames.insert and frames.remove shift cels and tags the way Aseprite does", function()
  local id = call("new_sprite", { width = 1, height = 1 }).spriteId
  local px = function(c) return rgbaCanvas(1, 1, { { 0, 0, c } }) end
  local r = call("commit", {
    sprite = id, label = "seed",
    ops = {
      { op = "frames.set", count = 4, durations = { 100, 100, 100, 100 } },
      { op = "tag.set", name = "a", from = 0, to = 1, direction = "forward" },
      { op = "tag.set", name = "b", from = 2, to = 3, direction = "forward" },
    },
    writes = { { layer = "Layer 1", frame = 2, next = 0 } },
  }, { px(RED) })
  check(r.applied, "seed: " .. tostring(r.message))

  r = call("commit", {
    sprite = id, label = "insert",
    ops = { { op = "frames.insert", at = 2, count = 2, durations = { 50, 60 } } },
    writes = { { layer = "Layer 1", frame = 2, next = 0 } },
  }, { px(BLUE) })
  check(r.applied, "insert: " .. tostring(r.message))
  local s = snap(id)
  local d = {}
  for i, f in ipairs(s.result.frames) do d[i] = f.duration end
  same(d, { 100, 100, 50, 60, 100, 100 }, "durations")
  same(s.result.tags, {
    { name = "a", from = 0, to = 3, direction = "forward", color = "#000000ff" },
    { name = "b", from = 4, to = 5, direction = "forward", color = "#000000ff" },
  }, "a grows over the new frames, b shifts")
  check(celBytes(s, "Layer 1", 4) == px(RED), "the old frame 2 cel is now on frame 4")
  check(celBytes(s, "Layer 1", 2) == px(BLUE), "the write landed on the new frame")

  r = call("commit", { sprite = id, label = "rm", ops = { { op = "frames.remove", at = 4, count = 2 } }, writes = {} })
  check(r.applied, "remove: " .. tostring(r.message))
  s = snap(id)
  check(#s.result.frames == 4 and celBytes(s, "Layer 1", 4) == nil, "frames 4-5 removed")
  same(s.result.tags, { { name = "a", from = 0, to = 3, direction = "forward", color = "#000000ff" } }, "b had no frames left")

  r = call("commit", { sprite = id, label = "all", ops = { { op = "frames.remove", at = 0, count = 4 } }, writes = {} })
  check(r.reason == "structure", "cannot remove every frame")
  r = call("commit", { sprite = id, label = "far", ops = { { op = "frames.insert", at = 9, count = 1, durations = { 1 } } }, writes = {} })
  check(r.reason == "structure", "insert past the end")
end)

case("an op's checks reject a removed frame the artist changed and pass one that matches", function()
  local id = call("new_sprite", { width = 1, height = 1 }).spriteId
  local px = function(c) return rgbaCanvas(1, 1, { { 0, 0, c } }) end
  local r = call("commit", {
    sprite = id, label = "seed",
    ops = { { op = "frames.set", count = 3, durations = { 100, 100, 100 } } },
    writes = { { layer = "Layer 1", frame = 1, next = 0 } },
  }, { px(RED) })
  check(r.applied, "seed: " .. tostring(r.message))
  local before = snap(id)

  local blobs
  r, blobs = call("commit", {
    sprite = id, label = "stale",
    ops = { { op = "frames.remove", at = 1, count = 1, checks = {
      { id = 0, layer = "Layer 1", frame = 1, base = 0 },
      { id = 1, layer = "Layer 1", frame = 2 },
    } } },
    writes = {},
  }, { px(BLUE) })
  same(r, { applied = false, reason = "conflict", conflicts = { { check = 0, blob = 0 } } }, "reply")
  check(blobs[1] == px(RED), "reply carries the cel as it is now")
  same(snap(id), before, "sprite unchanged")

  r = call("commit", {
    sprite = id, label = "fresh",
    ops = { { op = "frames.remove", at = 1, count = 1, checks = { { id = 0, layer = "Layer 1", frame = 1, base = 0 } } } },
    writes = {},
  }, { px(RED) })
  check(r.applied, "matching check: " .. tostring(r.message))
  check(#snap(id).result.frames == 2, "frame removed")
end)

case("indexed sprite round-trips index bytes", function()
  local id = call("new_sprite", { width = 3, height = 2, colorMode = "indexed" }).spriteId
  local s = snap(id)
  check(s.result.sprite.colorMode == "indexed" and s.result.sprite.transparentIndex == 0, "mode and transparent index")
  check(#s.result.palette > 3 and s.result.palette[1]:match("^#%x+$"), "palette as #rrggbbaa")
  local bytes = string.char(0, 2, 3, 0, 3, 0)
  local r = call("commit", {
    sprite = id, label = "idx", ops = {},
    writes = { { layer = "Layer 1", frame = 0, base = celBytes(s, "Layer 1", 0) and 0 or nil, next = 1 } },
  }, { string.rep("\0", 6), bytes })
  check(r.applied, "applied")
  check(celBytes(snap(id), "Layer 1", 0) == bytes, "indexed bytes back")
end)

case("gray sprite round-trips value and alpha bytes", function()
  local id = call("new_sprite", { width = 2, height = 2, colorMode = "gray" }).spriteId
  local s = snap(id)
  check(s.result.sprite.colorMode == "gray", "mode")
  local bytes = string.char(200, 255, 0, 0, 0, 0, 90, 128)
  local r = call("commit", {
    sprite = id, label = "gray", ops = {},
    writes = { { layer = "Layer 1", frame = 0, base = celBytes(s, "Layer 1", 0) and 0 or nil, next = 1 } },
  }, { string.rep("\0", 8), bytes })
  check(r.applied, "applied")
  check(celBytes(snap(id), "Layer 1", 0) == bytes, "gray bytes back")
end)

local function indexedSprite(bytes)
  local id = call("new_sprite", { width = 3, height = 1, colorMode = "indexed" }).spriteId
  call("palette", { sprite = id, colors = { "#00000000", "#ff0000", "#00ff00", "#0000ff" } })
  call("commit", { sprite = id, label = "idx", ops = {}, writes = { { layer = "Layer 1", frame = 0, next = 0 } } },
    { bytes })
  return id
end

case("palette with remap reorders entries and keeps every pixel's colour in one undo step", function()
  local id = indexedSprite(string.char(1, 2, 3))
  local sprite = app.activeSprite
  sprite.layers[1].isContinuous = true
  sprite:newFrame()
  local r = call("palette", {
    sprite = id, colors = { "#00000000", "#0000ff", "#ff0000", "#00ff00" }, remap = { 0, 2, 3, 1 },
  })
  same(r.palette, { "#00000000", "#0000ffff", "#ff0000ff", "#00ff00ff" }, "palette reply")
  local s = snap(id)
  check(celBytes(s, "Layer 1", 0) == string.char(2, 3, 1), "frame 0 indices remapped")
  check(celBytes(s, "Layer 1", 1) == string.char(2, 3, 1), "linked frame 1 remapped once")
  app.undo()
  check(celBytes(snap(id), "Layer 1", 0) == string.char(1, 2, 3), "undo restores the indices")
  check(snap(id).result.palette[2] == "#ff0000ff", "undo restores the palette")
end)

case("palette without remap keeps indices, so pixels take the new colours", function()
  local id = indexedSprite(string.char(1, 2, 3))
  call("palette", { sprite = id, colors = { "#00000000", "#ffffff", "#00ff00", "#0000ff" } })
  local s = snap(id)
  check(celBytes(s, "Layer 1", 0) == string.char(1, 2, 3), "indices kept")
  check(s.result.palette[2] == "#ffffffff", "entry 1 changed")
  failsWith(function() call("palette", { sprite = id, colors = {} }) end, "1 to 256 colours")
  failsWith(function() call("palette", { sprite = id, colors = { "nope" } }) end, "Bad colour 'nope'")
end)

case("palette from the art quantizes an RGB sprite and refuses indexed ones", function()
  local id = call("new_sprite", { width = 3, height = 1 }).spriteId
  call("commit", { sprite = id, label = "rgb", ops = {}, writes = { { layer = "Layer 1", frame = 0, next = 0 } } },
    { rgbaCanvas(3, 1, { { 0, 0, RED }, { 1, 0, BLUE }, { 2, 0, RED } }) })
  local r = call("palette", { sprite = id, from = "art", max = 4 })
  check(#r.palette <= 4, "at most 4 entries, got " .. #r.palette)
  local has = {}
  for _, c in ipairs(r.palette) do has[c] = true end
  check(has["#ff0000ff"] and has["#0000ffff"], "art colours in the palette")
  local idx = indexedSprite(string.char(1, 2, 3))
  failsWith(function() call("palette", { sprite = idx, from = "art" }) end, "needs an RGB sprite")
end)

case("color_mode converts RGB to indexed and back, keeping the artist's active sprite", function()
  local id = call("new_sprite", { width = 2, height = 1 }).spriteId
  call("commit", { sprite = id, label = "rgb", ops = {}, writes = { { layer = "Layer 1", frame = 0, next = 0 } } },
    { rgbaCanvas(2, 1, { { 0, 0, RED }, { 1, 0, BLUE } }) })
  call("palette", { sprite = id, colors = { "#00000000", "#ff0000", "#0000ff" } })
  local other = call("new_sprite", { width = 2, height = 2 }).spriteId
  local r = call("color_mode", { sprite = id, mode = "indexed", dither = "none" })
  same(r, { colorMode = "indexed", change = r.change }, "reply")
  check(call("sprites", {}).active == other, "active sprite kept")
  local s = snap(id)
  check(s.result.sprite.colorMode == "indexed", "indexed now")
  check(celBytes(s, "Layer 1", 0) == string.char(1, 2), "pixels mapped to their palette entries")
  call("color_mode", { sprite = id, mode = "rgb" })
  check(celBytes(snap(id), "Layer 1", 0) == rgbaCanvas(2, 1, { { 0, 0, RED }, { 1, 0, BLUE } }), "back to the same RGB")
  check(call("color_mode", { sprite = id, mode = "gray" }).colorMode == "gray", "gray")
  failsWith(function() call("color_mode", { sprite = id, mode = "cmyk" }) end, "Unknown colour mode 'cmyk'")
  failsWith(function() call("color_mode", { sprite = id, mode = "rgb", dither = "x" }) end, "Unknown dither 'x'")
end)

case("an id from before a restart finds no sprite", function()
  local id = call("new_sprite", { width = 2, height = 2 }).spriteId
  local time = os.time
  os.time = function() return time() + 1 end
  local restarted = module("handlers")
  os.time = time
  local now = restarted.handle("sprites", {}, {}).sprites
  check(#now > 0, "the sprites are still open")
  for _, s in ipairs(now) do check(s.id ~= id, "another id for " .. s.name) end
  failsWith(function() restarted.handle("snapshot", { sprite = id }, {}) end, "No open sprite")
end)

case("sprites lists stable ids and select activates by id or name", function()
  local a = call("new_sprite", { width = 5, height = 5 }).spriteId
  local b = call("new_sprite", { width = 6, height = 6 }).spriteId
  check(a ~= b, "distinct ids")
  local r = call("sprites", {})
  check(r.active == b, "newest is active")
  local seen = {}
  for _, s in ipairs(r.sprites) do seen[s.id] = s end
  check(seen[a].width == 5 and seen[a].active == false and seen[b].active == true and seen[a].frames == 1, "entries")
  r = call("sprites", { select = a })
  check(r.active == a and app.activeSprite.width == 5, "select by id")
  check(call("sprites", {}).active == a, "ids stable across calls")
  failsWith(function() call("sprites", { select = 999 }) end, "No open sprite '999'")
end)

case("save, open and their errors", function()
  local id = call("new_sprite", { width = 2, height = 2 }).spriteId
  failsWith(function() call("save", {}) end, "never been saved")
  local path = app.fs.joinPath(dir, "saved.aseprite")
  call("commit", { sprite = id, label = "px", ops = {}, writes = { { layer = "Layer 1", frame = 0, next = 0 } } },
    { rgbaCanvas(2, 2, { { 1, 0, RED } }) })
  same(call("save", { path = path }), { saved = path, copy = false }, "save reply")
  check(app.fs.isFile(path), "file written")
  same(call("save", {}), { saved = path, copy = false }, "save to its own file")
  local saved = snap(id)
  app.activeSprite:close()
  failsWith(function() call("open", { path = path .. ".missing" }) end, "File not found: " .. path .. ".missing")
  local r = call("open", { path = path })
  check(r.spriteId ~= id and r.width == 2, "open reply")
  local reopened = snap(r.spriteId)
  check(reopened.result.sprite.path == path, "path reported")
  check(celBytes(reopened, "Layer 1", 0) == celBytes(saved, "Layer 1", 0), "pixels survive the file")
end)

case("backup copies a sprite that is not active without touching it", function()
  local a = call("new_sprite", { width = 2, height = 2 }).spriteId
  local own = app.fs.joinPath(dir, "own.aseprite")
  call("save", { path = own })
  call("commit", { sprite = a, label = "dirty", ops = {}, writes = { { layer = "Layer 1", frame = 0, next = 0 } } },
    { rgbaCanvas(2, 2, { { 0, 1, RED } }) })
  local spriteA = app.activeSprite
  check(spriteA.isModified, "a is dirty")
  local b = call("new_sprite", { width = 3, height = 3 }).spriteId
  local target = app.fs.joinPath(dir, "backup.aseprite")
  same(call("backup", { sprite = a, path = target }), { saved = target, copy = true }, "backup reply")
  check(app.fs.isFile(target), "copy written")
  check(spriteA.filename == own and spriteA.isModified, "file name and dirty state kept")
  check(call("sprites", {}).active == b, "active sprite unchanged")
  failsWith(function() call("backup", { sprite = 4242, path = target }) end, "No open sprite '4242'")
end)

local function dot(id, x, label)
  local base = celBytes(snap(id), "Layer 1", 0)
  return call("commit", {
    sprite = id, label = label, ops = {},
    writes = { { layer = "Layer 1", frame = 0, base = base and 0 or nil, next = base and 1 or 0 } },
  }, base and { base, rgbaCanvas(4, 1, { { x, 0, RED } }) } or { rgbaCanvas(4, 1, { { x, 0, RED } }) })
end

local function artistStroke(sprite, x)
  app.transaction("Pencil", function() sprite.layers[1]:cel(1).image:drawPixel(x, 0, Color(0, 0, 255)) end)
end

case("undo_steps tells the agent's steps from the artist's, and undo refuses the artist's", function()
  local id = call("new_sprite", { width = 4, height = 1 }).spriteId
  local sprite = app.activeSprite
  dot(id, 0, "first")
  dot(id, 1, "second")
  artistStroke(sprite, 3)
  local h = call("undo_steps", { sprite = id })
  check(h.undoSteps == 3 and h.redoSteps == 0, "three steps")
  check(h.undo[1].agent == false and h.undo[1].label == nil and type(h.undo[1].time) == "string", "artist on top")
  same(h.undo[2], { agent = true, label = "second" }, "agent step")
  local other = call("new_sprite", { width = 2, height = 2 }).spriteId
  failsWith(function() call("history", { action = "undo", sprite = id, guard = true }) end,
    "step 1 back is an edit the artist made at " .. h.undo[1].time)
  check(sprite.undoHistory.undoSteps == 3, "refused undo changes nothing")
  local r = call("history", { action = "undo", sprite = id, steps = 2, guard = true, force = true })
  check(r.steps == 2 and r.items[1].agent == false and r.items[2].label == "second", "force undoes and names both")
  check(call("sprites", {}).active == other, "the active sprite stays")
  same(call("history", { action = "undo", sprite = id, steps = 5, guard = true }).items,
    { { agent = true, label = "first" } }, "undo stops at the bottom")
  local redo = call("history", { action = "redo", sprite = id, steps = 1 })
  same(redo.items, { { agent = true, label = "first" } }, "redo names what it reapplied")
end)

case("an artist stroke after an undo replaces the undone agent step", function()
  local id = call("new_sprite", { width = 4, height = 1 }).spriteId
  local sprite = app.activeSprite
  dot(id, 0, "keep")
  dot(id, 1, "undone")
  app.undo()
  artistStroke(sprite, 2)
  local h = call("undo_steps", { sprite = id })
  check(h.undoSteps == 2 and h.redoSteps == 0 and #h.redo == 0, "redo branch dropped")
  check(h.undo[1].agent == false and h.undo[2].label == "keep", "artist above keep")
  call("palette", { sprite = id, colors = { "#000000", "#ff0000" }, label = "setPalette" })
  same(call("undo_steps", { sprite = id, limit = 1 }).undo, { { agent = true, label = "setPalette" } }, "palette step")
end)

case("steps from before the extension saw a sprite are unknown", function()
  local sprite = Sprite(4, 1)
  artistStroke(sprite, 0)
  local id = call("sprites", {}).active
  local h = call("undo_steps", { sprite = id })
  same(h.undo, { { agent = false } }, "unknown step")
  failsWith(function() call("history", { action = "undo", sprite = id, guard = true }) end,
    "from before the extension watched this sprite")
  same(call("history", { action = "undo", sprite = id }).steps, 1, "an unguarded undo still works")
  sprite:close()
end)

case("read_file snapshots a file without leaving it open; open copy has no file", function()
  local id = call("new_sprite", { width = 4, height = 1 }).spriteId
  dot(id, 2, "px")
  local path = app.fs.joinPath(dir, "checkpoint.aseprite")
  call("backup", { sprite = id, path = path })
  local count = #app.sprites
  local r, blobs = call("read_file", { path = path })
  check(#app.sprites == count, "no sprite left open")
  check(call("sprites", {}).active == id, "active sprite unchanged")
  check(r.sprite.width == 4, "snapshot of the file")
  local saved = snap(id)
  check(celBytes({ result = r, blobs = blobs }, "Layer 1", 0) == celBytes(saved, "Layer 1", 0), "pixels match")
  failsWith(function() call("read_file", { path = path .. ".x" }) end, "File not found")
  local c = call("open", { path = path, copy = true })
  check(#app.sprites == count + 1, "only the copy opens")
  local copy = app.activeSprite
  check(copy.filename == "checkpoint.aseprite", "the copy has no folder: " .. copy.filename)
  failsWith(function() call("save", { sprite = c.spriteId }) end, "never been saved")
  check(celBytes(snap(c.spriteId), "Layer 1", 0) == celBytes(saved, "Layer 1", 0), "copy pixels")
  copy:close()
end)

case("plugin init adds File > Aseprite MCP... and waits for a token", function()
  local command
  local fake = {
    path = ext, preferences = {},
    newCommand = function(_, def) command = def end,
  }
  init(fake)
  check(command and command.title == "Aseprite MCP..." and command.group == "file_scripts", "menu command")
  check(fake.preferences.token == nil, "no token, no connection")
  exit(fake)
end)

case("unknown command is an error", function()
  failsWith(function() call("nope", {}) end, "Unknown command 'nope'")
end)

case("binary frame decodes what Node encoded", function()
  local f = assert(io.open(app.fs.joinPath(dir, "node-frame.bin"), "rb"))
  local data = f:read("a")
  f:close()
  local msg, blobs = wire.decodeFrame(data)
  same(msg, { id = 7, cmd = "x", args = { text = "é \"q\"\n", n = -2.5, list = { 1, true } } }, "msg")
  same(blobs, { "\1\2\3", "" }, "blobs")
end)

-- Aseprite's own flattening of a 2-layer sprite in every blend mode, for render.test-style comparison in Node.
local function blendFixture()
  local w, h = 32, 32
  local seed = 12345
  local function rand(n)
    seed = (seed * 1103515245 + 12345) % 2147483648
    return (seed // 65536) % n
  end
  local function channelBytes()
    local out, list = {}, {}
    local alphas = { 0, 255, 255, 255, 128, 64, 200, 1 }
    for i = 1, w * h do
      local a = alphas[rand(#alphas) + 1]
      local px = a == 0 and rand(4) == 0 and { 0, 0, 0, 0 } or { rand(256), rand(256), rand(256), a }
      out[i] = string.char(table.unpack(px))
      for _, v in ipairs(px) do list[#list + 1] = v end
    end
    return table.concat(out), list
  end
  local sprite = Sprite(w, h)
  local bottomBytes, bottom = channelBytes()
  local topBytes, top = channelBytes()
  local base = Image(sprite.spec)
  base.bytes = bottomBytes
  sprite:newCel(sprite.layers[1], 1, base, Point(0, 0))
  local layer = sprite:newLayer()
  local img = Image(sprite.spec)
  img.bytes = topBytes
  sprite:newCel(layer, 1, img, Point(0, 0))
  layer.opacity = 200
  local modes = {}
  for mode, name in pairs(BLEND_MODE_NAMES) do
    layer.blendMode = mode
    local flat = Image(sprite.spec)
    flat:drawSprite(sprite, 1)
    local list = {}
    for i = 1, #flat.bytes do list[i] = flat.bytes:byte(i) end
    modes[name] = list
  end
  sprite:close()
  -- A group holding a normal layer and a multiply layer over the bottom layer: Aseprite blends each child
  -- straight onto what is below the group.
  local gs = Sprite(w, h)
  local gBase = Image(gs.spec)
  gBase.bytes = bottomBytes
  gs:newCel(gs.layers[1], 1, gBase, Point(0, 0))
  local group = gs:newGroup()
  local midBytes, mid = channelBytes()
  local midLayer = gs:newLayer()
  midLayer.parent = group
  local midImg = Image(gs.spec)
  midImg.bytes = midBytes
  gs:newCel(midLayer, 1, midImg, Point(0, 0))
  local topLayer = gs:newLayer()
  topLayer.parent = group
  topLayer.blendMode = BlendMode.MULTIPLY
  topLayer.opacity = 200
  local topImg = Image(gs.spec)
  topImg.bytes = topBytes
  gs:newCel(topLayer, 1, topImg, Point(0, 0))
  assert(gs.layers[2].layers[1] == midLayer and gs.layers[2].layers[2] == topLayer, "group order")
  local gflat = Image(gs.spec)
  gflat:drawSprite(gs, 1)
  local grouped = {}
  for i = 1, #gflat.bytes do grouped[i] = gflat.bytes:byte(i) end
  gs:close()
  return { width = w, height = h, opacity = 200, bottom = bottom, top = top, modes = modes, mid = mid, grouped = grouped }
end

local results = {}
local function slicesOp(remove, set)
  return { op = "slices.set", remove = remove, set = set }
end

case("slices.set creates, snapshots, renames, clears and removes slices in one undo step each", function()
  local id = call("new_sprite", { width = 16, height = 16 }).spriteId
  local r = call("commit", { sprite = id, label = "slices", ops = { slicesOp({}, {
    { name = "btn|a, b", bounds = { 1, 2, 10, 8 }, center = { 2, 2, 6, 4 }, pivot = { 5, 7 }, color = "#0080ffff", data = "hi" },
    { name = "plain", bounds = { 0, 0, 4, 4 } },
  }) } })
  check(r.applied, "applied")
  local slices = snap(id).result.slices
  same(slices, {
    { name = "plain", bounds = { 0, 0, 4, 4 } },
    { name = "btn|a, b", bounds = { 1, 2, 10, 8 }, center = { 2, 2, 6, 4 }, pivot = { 5, 7 }, color = "#0080ffff", data = "hi" },
  }, "snapshot slices, newest first as Aseprite lists them in memory")
  r = call("commit", { sprite = id, label = "edit", ops = { slicesOp({ "plain" }, {
    { from = "btn|a, b", name = "b", bounds = { 1, 2, 10, 8 } },
  }) } })
  check(r.applied, "edit applied")
  same(snap(id).result.slices, { { name = "b", bounds = { 1, 2, 10, 8 } } }, "pivot, centre, colour and data cleared")
  call("history", { action = "undo", steps = 1 })
  same(snap(id).result.slices, slices, "one undo restores the slices")
end)

case("slices.set resolves every target first, so swapped names land on the right slices", function()
  local id = call("new_sprite", { width = 8, height = 8 }).spriteId
  call("commit", { sprite = id, label = "two", ops = { slicesOp({}, {
    { name = "a", bounds = { 0, 0, 1, 1 } }, { name = "b", bounds = { 0, 0, 2, 2 } },
  }) } })
  call("commit", { sprite = id, label = "swap", ops = { slicesOp({}, {
    { from = "a", name = "b", bounds = { 0, 0, 1, 1 } }, { from = "b", name = "a", bounds = { 0, 0, 2, 2 } },
  }) } })
  same(snap(id).result.slices, {
    { name = "a", bounds = { 0, 0, 2, 2 } }, { name = "b", bounds = { 0, 0, 1, 1 } },
  }, "swapped")
end)

case("slices.set on a missing slice is a structure failure and changes nothing", function()
  local id = call("new_sprite", { width = 8, height = 8 }).spriteId
  local r = call("commit", { sprite = id, label = "bad", ops = { slicesOp({}, {
    { name = "new", bounds = { 0, 0, 1, 1 } }, { from = "gone", name = "x", bounds = { 0, 0, 1, 1 } },
  }) } })
  same(r, { applied = false, reason = "structure", message = "slice 'gone' does not exist" }, "reply")
  same(snap(id).result.slices, {}, "no slices")
end)

-- Slice names in the order Aseprite's own sheet export lists them.
local function exportedSliceNames(sprite, name)
  app.activeSprite = sprite
  local data = app.fs.joinPath(dir, name .. ".json")
  app.command.ExportSpriteSheet {
    ui = false, type = SpriteSheetType.HORIZONTAL, textureFilename = app.fs.joinPath(dir, name .. ".png"),
    dataFilename = data, dataFormat = SpriteSheetDataFormat.JSON_ARRAY, listSlices = true,
  }
  local f = io.open(data, "r")
  local meta = json.decode(f:read("a")).meta
  f:close()
  local names = {}
  for i, slice in ipairs(meta.slices) do names[i] = slice.name end
  return names
end

local function snapSliceNames(ref)
  local names = {}
  for i, slice in ipairs(snap(ref).result.slices) do names[i] = slice.name end
  return names
end

case("snapshot lists slices in Aseprite's export order, in memory and reopened from disk", function()
  local id = call("new_sprite", { width = 8, height = 8 }).spriteId
  call("commit", { sprite = id, label = "one", ops = { slicesOp({}, { { name = "first", bounds = { 0, 0, 1, 1 } } }) } })
  call("commit", { sprite = id, label = "two", ops = { slicesOp({}, { { name = "second", bounds = { 0, 0, 2, 2 } } }) } })
  local memory = snapSliceNames(id)
  same(memory, { "second", "first" }, "in memory")
  same(memory, exportedSliceNames(app.activeSprite, "order-memory"), "in memory matches Aseprite's export")
  local path = app.fs.joinPath(dir, "order.aseprite")
  call("backup", { sprite = id, path = path })
  local reopened = call("open", { path = path }).id
  local disk = snapSliceNames(reopened)
  same(disk, { "first", "second" }, "reopened")
  same(disk, exportedSliceNames(app.activeSprite, "order-disk"), "reopened matches Aseprite's export")
end)

case("clearing a pivot keeps the slice and its user properties", function()
  local id = call("new_sprite", { width = 8, height = 8 }).spriteId
  call("commit", { sprite = id, label = "s", ops = { slicesOp({}, { { name = "s", bounds = { 0, 0, 4, 4 }, pivot = { 1, 2 } } }) } })
  local sprite = app.activeSprite
  local slice = sprite.slices[1]
  slice.properties.hp = 3
  slice.properties("game").team = "red"
  local r = call("commit", { sprite = id, label = "clear", ops = { slicesOp({}, { { from = "s", name = "s", bounds = { 0, 0, 4, 4 } } }) } })
  check(r.applied, "applied")
  same(snap(id).result.slices, { { name = "s", bounds = { 0, 0, 4, 4 } } }, "pivot cleared")
  check(sprite.slices[1] == slice, "same slice")
  check(slice.properties.hp == 3 and slice.properties("game").team == "red", "properties kept")
  local path = app.fs.joinPath(dir, "pivot.aseprite")
  call("backup", { sprite = id, path = path })
  local reopened = app.open(path)
  check(reopened.slices[1].pivot == nil, "no pivot on disk")
end)

case("tags keep pingpong_reverse", function()
  local id = call("new_sprite", { width = 4, height = 4 }).spriteId
  local r = call("commit", { sprite = id, label = "t", ops = {
    { op = "frames.set", count = 2, durations = { 100, 100 } },
    { op = "tag.set", name = "back", from = 0, to = 1, direction = "pingpong_reverse" },
  } })
  check(r.applied, "applied")
  check(app.activeSprite.tags[1].aniDir == AniDir.PING_PONG_REVERSE, "aniDir")
  same(snap(id).result.tags, { { name = "back", from = 0, to = 1, direction = "pingpong_reverse", color = "#000000ff" } }, "snapshot")
end)

case("canvas.resize moves slices with the art", function()
  local id = call("new_sprite", { width = 8, height = 8 }).spriteId
  call("commit", { sprite = id, label = "s", ops = { slicesOp({}, { { name = "s", bounds = { 1, 1, 2, 2 } } }) } })
  call("commit", { sprite = id, label = "grow", ops = { { op = "canvas.resize", width = 12, height = 12, x = 2, y = 3 } } })
  same(snap(id).result.slices, { { name = "s", bounds = { 3, 4, 2, 2 } } }, "moved")
end)

local function openIds()
  local ids = {}
  for i, s in ipairs(call("sprites").sprites) do ids[i] = s.id end
  return ids
end

local function contains(list, x)
  for _, v in ipairs(list) do
    if v == x then return true end
  end
  return false
end

case("duplicate is an exact copy: groups, frames, durations, tags, slices, blend, opacity, palette, cels", function()
  local id = call("new_sprite", { width = 4, height = 4 }).spriteId
  call("commit", { sprite = id, label = "build", ops = {
    { op = "layer.add", path = "g", group = true },
    { op = "layer.add", path = "g/fx" },
    { op = "layer.set", path = "g/fx", blend = "multiply", opacity = 100 },
    { op = "frames.set", count = 3, durations = { 100, 150, 250 } },
    { op = "tag.set", name = "walk", from = 1, to = 2, direction = "pingpong" },
    slicesOp({}, { { name = "hit", bounds = { 1, 1, 2, 2 }, pivot = { 1, 0 } } }),
    { op = "palette.append", colors = { "#123456ff" } },
  }, writes = { { layer = "g/fx", frame = 1, base = nil, next = 0 } } }, { rgbaCanvas(4, 4, { { 1, 2, RED } }) })
  local source = app.activeSprite
  source.layers[2].layers[1]:cel(2).opacity = 77
  local before = snap(id)
  local r = call("duplicate", { sprite = id, owner = "o1" })
  check(r.spriteId ~= id and r.sprite == true, "a new id")
  check(r.name == "Sprite Copy", "copy name: " .. tostring(r.name))
  local after = snap(r.spriteId)
  same(after.result.layers, before.result.layers, "layers")
  same(after.result.frames, before.result.frames, "durations")
  same(after.result.tags, before.result.tags, "tags")
  same(after.result.slices, before.result.slices, "slices")
  same(after.result.palette, before.result.palette, "palette")
  check(after.result.sprite.colorMode == "rgb", "colour mode")
  check(celBytes(after, "g/fx", 1) == celBytes(before, "g/fx", 1), "cel pixels")
  check(app.activeSprite.layers[2].layers[1]:cel(2).opacity == 77, "cel opacity")
  check(after.result.sprite.path == nil, "no file")
end)

case("duplicate names: Aseprite's 'Copy' before the extension, or the given name", function()
  local id = call("new_sprite", { width = 2, height = 2, name = "hero.aseprite" }).spriteId
  check(call("duplicate", { sprite = id }).name == "hero Copy.aseprite", "default name")
  check(call("duplicate", { sprite = id, name = "v2" }).name == "v2", "given name")
  failsWith(function() call("duplicate", { sprite = id, name = "a/b" }) end, "without a folder")
end)

case("new_sprite name sets the tab title; activate false keeps the active sprite", function()
  local first = call("new_sprite", { width = 2, height = 2 }).spriteId
  local artist = app.activeSprite
  local r = call("new_sprite", { width = 2, height = 2, name = "hero", activate = false })
  check(r.name == "hero", "reply name")
  check(app.activeSprite == artist, "active sprite kept")
  local listed
  for _, s in ipairs(call("sprites").sprites) do
    if s.id == r.spriteId then listed = s end
  end
  check(listed and listed.name == "hero" and not listed.active, "sprites() shows the name, not active")
  check(snap("hero").result.sprite.id == r.spriteId, "found by name")
  local d = call("duplicate", { sprite = r.spriteId, activate = false })
  check(app.activeSprite == artist, "duplicate keeps the active sprite")
  check(call("new_sprite", { width = 2, height = 2 }).spriteId ~= first, "default activates")
  check(app.activeSprite ~= artist, "default activates the new sprite")
  check(d.spriteId ~= nil, "dup id")
end)

case("close removes the sprite from app.sprites; unsaved changes need the owner or discard", function()
  local count = #app.sprites
  local id = call("new_sprite", { width = 2, height = 2, owner = "me" }).spriteId
  call("commit", { sprite = id, label = "art", writes = { { layer = "Layer 1", frame = 0, base = nil, next = 0 } } },
    { rgbaCanvas(2, 2, { { 0, 0, RED } }) })
  check(app.activeSprite.isModified, "modified after a commit")
  failsWith(function() call("close", { sprite = id, owner = "other" }) end, "has unsaved changes")
  failsWith(function() call("close", { sprite = id }) end, "pass { discard: true }")
  same(call("close", { sprite = id, owner = "me" }), { closed = id }, "owner closes")
  check(#app.sprites == count, "gone from app.sprites")
  check(not contains(openIds(), id), "gone from sprites()")
  failsWith(function() call("snapshot", { sprite = id }) end, "No open sprite")

  local other = call("new_sprite", { width = 2, height = 2 }).spriteId
  call("commit", { sprite = other, label = "art", writes = { { layer = "Layer 1", frame = 0, base = nil, next = 0 } } },
    { rgbaCanvas(2, 2, { { 0, 0, BLUE } }) })
  call("close", { sprite = other, discard = true })
  check(not contains(openIds(), other), "discard closes")

  local clean = call("new_sprite", { width = 2, height = 2 }).spriteId
  failsWith(function() call("close", { sprite = clean, pending = true }) end, "has uncommitted edits")
  call("close", { sprite = clean })
  check(not contains(openIds(), clean), "a clean sprite closes")
  failsWith(function() call("close", {}) end, "close needs a sprite id")
end)

case("a commit to a sprite that is not active changes only it, as one undo step, or not at all", function()
  local a = call("new_sprite", { width = 4, height = 4 }).spriteId
  local artist = app.activeSprite
  local b = call("new_sprite", { width = 4, height = 4, activate = false }).spriteId
  check(app.activeSprite == artist, "a stays active")
  local r = call("commit", { sprite = b, label = "bg", ops = { { op = "layer.add", path = "top" } },
    writes = { { layer = "top", frame = 0, base = nil, next = 0 } } }, { rgbaCanvas(4, 4, { { 1, 1, RED } }) })
  check(r.applied, "applied")
  check(app.activeSprite == artist, "still a")
  check(not artist.isModified and #snap(a).result.layers == 1, "a untouched")
  check(#snap(b).result.layers == 2 and celBytes(snap(b), "top", 0) ~= nil, "b changed")
  local bad = call("commit", { sprite = b, label = "bad", ops = {
    { op = "layer.add", path = "more" }, { op = "layer.remove", path = "missing" },
  } })
  check(bad.applied == false and bad.reason == "structure", "bad op fails")
  check(#snap(b).result.layers == 2, "a failed commit leaves b unchanged")
  call("history", { sprite = b, action = "undo" })
  same(snap(b).result.layers, { { path = "Layer 1", visible = true, opacity = 255, blend = "normal", group = false } },
    "one undo reverts the whole commit")
  check(not artist.isModified and #snap(a).result.layers == 1, "a still untouched")
  -- history switches to the sprite it undoes; the artist goes back to a.
  app.activeSprite = artist
  call("palette", { sprite = b, colors = { "#000000ff", "#ff0000ff" } })
  check(app.activeSprite == artist and not artist.isModified, "a palette change on b leaves a alone")
  same(snap(b).result.palette, { "#000000ff", "#ff0000ff" }, "b palette")
end)

case("a name is not a file: path stays nil and save needs a path, even when the name exists on disk", function()
  local f = assert(io.open("mcp-name-probe.txt", "w"))
  f:write("x")
  f:close()
  local id = call("new_sprite", { width = 2, height = 2, name = "mcp-name-probe.txt" }).spriteId
  check(snap(id).result.sprite.path == nil, "no path")
  failsWith(function() call("save", { sprite = id }) end, "pass a path")
  os.remove("mcp-name-probe.txt")
  local saved = app.fs.joinPath(dir, "dup-source.aseprite")
  local src = call("new_sprite", { width = 2, height = 2 }).spriteId
  call("save", { sprite = src, path = saved })
  check(snap(src).result.sprite.path == saved, "source has its file")
  local copy = call("duplicate", { sprite = src })
  check(copy.name == "dup-source Copy.aseprite", "copy name: " .. tostring(copy.name))
  check(snap(copy.spriteId).result.sprite.path == nil, "the copy has no file")
  failsWith(function() call("save", { sprite = copy.spriteId }) end, "pass a path")
end)

case("snapshot sends the selection's shape only when it is not a plain rectangle", function()
  local id = call("new_sprite", { width = 6, height = 5 }).spriteId
  local sprite = app.activeSprite
  sprite.selection:select(Rectangle(1, 1, 3, 2))
  local plain = snap(id).result
  same(plain.selection, { 1, 1, 3, 2 }, "rect")
  check(plain.selectionMask == nil, "no mask for a rectangle")
  sprite.selection:add(Selection(Rectangle(4, 3, 1, 1)))
  sprite.selection:subtract(Selection(Rectangle(2, 1, 1, 1)))
  local shaped = snap(id).result
  same(shaped.selection, { 1, 1, 4, 3 }, "bounds")
  same(shaped.selectionMask, { "#.#.", "###.", "...#" }, "mask rows")
  sprite.selection:deselect()
  local none = snap(id).result
  check(none.selection == nil and none.selectionMask == nil, "no selection")
end)

case("snapshot reports layer kinds and flags, layer and cel user data, cel opacity and z-index, and tag repeats", function()
  local id = call("new_sprite", { width = 2, height = 1 }).spriteId
  local sprite = app.activeSprite
  sprite:newEmptyFrame(2)
  local body = sprite.layers[1]
  body.name = "body"
  body.color = Color { r = 255, g = 0, b = 0, a = 255 }
  body.data = "layer-data"
  local cel = sprite:newCel(body, 1)
  cel.image:putPixel(0, 0, Color { r = 0, g = 255, b = 0, a = 255 })
  cel.opacity, cel.zIndex, cel.data = 128, 2, "event:Hit"
  cel.color = Color { r = 0, g = 0, b = 255, a = 255 }
  local plain = sprite:newCel(body, 2)
  plain.image:putPixel(1, 0, Color { r = 0, g = 255, b = 0, a = 255 })
  app.command.NewLayer { reference = true, name = "ref" }
  app.command.NewLayer { tilemap = true, name = "tiles" }
  local locked = sprite:newLayer()
  locked.name = "locked"
  locked.isEditable = false
  local tag = sprite:newTag(1, 2)
  tag.name, tag.repeats = "attack", 3
  local s = snap(id).result
  local byPath = {}
  for _, l in ipairs(s.layers) do byPath[l.path] = l end
  check(byPath.body.color == "#ff0000ff" and byPath.body.data == "layer-data", "layer user data")
  check(byPath.body.locked == nil and byPath.body.reference == nil, "unset flags are left out")
  check(byPath.ref.reference == true and byPath.tiles.tilemap == true and byPath.locked.locked == true, "flags")
  local cels = {}
  for _, c in ipairs(s.cels) do cels[c.layer .. "@" .. c.frame] = c end
  local c0, c1 = cels["body@0"], cels["body@1"]
  check(c0.opacity == 128 and c0.z == 2 and c0.data == "event:Hit" and c0.color == "#0000ffff", "cel props")
  check(c1.opacity == nil and c1.z == nil and c1.data == nil and c1.color == nil, "default props are left out")
  check(s.tags[1].repeats == 3, "tag repeats")
  app.activeLayer = body
  app.command.BackgroundFromLayer()
  local bg = false
  for _, l in ipairs(snap(id).result.layers) do bg = bg or l.background == true end
  check(bg, "background flag")
end)

case("commit sets tag colour, repeats, rename and remove, layer lock and user data, and cel props after the writes, as one undo step", function()
  local id = call("new_sprite", { width = 2, height = 1 }).spriteId
  local sprite = app.activeSprite
  sprite:newEmptyFrame(2)
  local old = sprite:newTag(2, 2)
  old.name = "gone"
  local before = snap(id)
  local px = rgbaCanvas(2, 1, { { 0, 0, RED } })
  local r = call("commit", {
    sprite = id, label = "meta",
    ops = {
      { op = "layer.add", path = "top" },
      { op = "layer.set", path = "Layer 1", locked = true, color = "#112233ff", data = "body" },
      { op = "tag.set", name = "walk", from = 0, to = 1, direction = "forward", color = "#ff0000ff", repeats = 2 },
      { op = "tag.set", name = "walk", from = 0, to = 1, direction = "forward", rename = "run" },
      { op = "tag.remove", name = "gone" },
    },
    writes = { { layer = "top", frame = 0, next = 0 }, { layer = "Layer 1", frame = 1, next = 0 } },
    props = { { layer = "top", frame = 0, opacity = 100, z = -1, data = "event:Step", color = "#00ff00ff" } },
  }, { px })
  check(r.applied, "applied: " .. tostring(r.message))
  local s = snap(id).result
  same(s.tags, { { name = "run", from = 0, to = 1, direction = "forward", color = "#ff0000ff", repeats = 2 } }, "tags")
  local l1
  for _, l in ipairs(s.layers) do if l.path == "Layer 1" then l1 = l end end
  check(l1.locked == true and l1.color == "#112233ff" and l1.data == "body", "layer set")
  check(celBytes(snap(id), "Layer 1", 1) == px, "a write lands on a layer the same commit locks")
  local c
  for _, x in ipairs(s.cels) do if x.layer == "top" then c = x end end
  check(c.layer == "top" and c.opacity == 100 and c.z == -1 and c.data == "event:Step" and c.color == "#00ff00ff", "cel props")
  call("history", { action = "undo", steps = 1 })
  same(snap(id), before, "one undo restores everything")
  local miss = call("commit", {
    sprite = id, label = "x", ops = {}, writes = {}, props = { { layer = "Layer 1", frame = 1, z = 1 } },
  })
  check(miss.applied == false and miss.reason == "structure" and miss.message:find("has no pixels", 1, true), "props on a missing cel")
  local clear = call("commit", {
    sprite = id, label = "x", ops = { { op = "layer.set", path = "Layer 1", color = "#00000000", data = "" } }, writes = {},
  })
  check(clear.applied, "clear applied")
  check(snap(id).result.layers[1].color == nil, "#00000000 clears the colour")
end)

local function changeOf(id)
  return call("snapshot", { sprite = id }).sprite.change
end

case("every change gives the sprite a new change number; reading, hiding and locking do not", function()
  local id = call("new_sprite", { width = 4, height = 1, colorMode = "indexed" }).spriteId
  local sprite = app.activeSprite
  local layer = sprite.layers[1]
  call("palette", { sprite = id, colors = { "#00000000", "#ff0000ff", "#00ff00ff" } })
  call("commit", { sprite = id, label = "seed", ops = {}, writes = { { layer = "Layer 1", frame = 0, next = 0 } } },
    { "\1\2\0\0" })
  local cel = layer:cel(1)
  local changes = {
    stroke = function() app.useTool { tool = "pencil", color = Color(1), points = { Point(3, 0) } } end,
    swatch = function()
      local p = Palette(sprite.palettes[1])
      p:setColor(2, Color { r = 0, g = 0, b = 255, a = 255 })
      sprite:setPalette(p)
    end,
    ["transparent index"] = function() sprite.transparentColor = 2 end,
    ["new layer"] = function() sprite:newLayer() end,
    ["layer name"] = function() layer.name = "ink" end,
    ["layer opacity"] = function() layer.opacity = 90 end,
    ["layer order"] = function() layer.stackIndex = #sprite.layers end,
    ["new frame"] = function() sprite:newEmptyFrame(2) end,
    duration = function() sprite.frames[1].duration = 0.5 end,
    ["cel place"] = function() cel.position = Point(-1, 0) end,
    ["cel opacity"] = function() cel.opacity = 80 end,
    tag = function() sprite:newTag(1, 1) end,
    slice = function() sprite:newSlice(Rectangle(0, 0, 1, 1)) end,
    tileset = function() app.command.NewLayer { tilemap = true, gridBounds = Rectangle(0, 0, 1, 1) } end,
    size = function() sprite:crop(0, 0, 3, 1) end,
    mode = function() app.command.ChangePixelFormat { ui = false, format = "rgb" } end,
    undo = function() app.undo() end,
    redo = function() app.redo() end,
  }
  for _, what in ipairs({
    "stroke", "swatch", "transparent index", "new layer", "layer name", "layer opacity", "layer order", "new frame",
    "duration", "cel place", "cel opacity", "tag", "slice", "tileset", "size", "mode", "undo", "redo",
  }) do
    local before = changeOf(id)
    app.activeSprite = sprite
    app.activeLayer = layer
    changes[what]()
    check(changeOf(id) ~= before, what .. " keeps the number")
    before = changeOf(id)
    check(changeOf(id) == before, "reading after " .. what .. " changes the number")
  end
  local before = changeOf(id)
  layer.isVisible = false
  layer.isEditable = false
  call("backup", { sprite = id, path = app.fs.joinPath(dir, "number.aseprite") })
  check(changeOf(id) == before, "hiding, locking and a backup keep the number")
end)

case("a change worked out on an old state is refused whole: no undo step, redo kept; with the number it is one step", function()
  local id = call("new_sprite", { width = 4, height = 1 }).spriteId
  local sprite = app.activeSprite
  dot(id, 0, "first")
  local old = changeOf(id)
  artistStroke(sprite, 3)
  dot(id, 1, "second")
  app.undo()
  -- undoHistory is a copy: read it anew each time.
  local function steps() return sprite.undoHistory.undoSteps, sprite.undoHistory.redoSteps end
  local before, undo, redo = snap(id), steps()
  check(undo == 2 and redo == 1, "one step to redo")
  local requests = {
    { "commit", { label = "crop", ops = { { op = "canvas.resize", width = 2, height = 1, x = 0, y = 0 } }, writes = {} } },
    { "palette", { colors = { "#000000ff" } } },
    { "palette", { from = "art", max = 4 } },
    { "color_mode", { mode = "gray" } },
  }
  for _, request in ipairs(requests) do
    local cmd, args = request[1], request[2]
    args.sprite, args.change = id, old
    same(call(cmd, args), { applied = false, reason = "stale", change = changeOf(id) }, cmd .. " reply")
    same(snap(id), before, cmd .. " changes nothing")
    local u, r = steps()
    check(u == undo and r == redo, cmd .. " keeps the undo and redo steps")
  end
  call("history", { sprite = id, action = "redo" })
  for _, request in ipairs(requests) do
    local cmd, args = request[1], request[2]
    local now, count = snap(id), steps()
    args.change = changeOf(id)
    local r = call(cmd, args)
    check(r.reason == nil, cmd .. " goes in: " .. tostring(r.message))
    check(r.change == nil or r.change == changeOf(id), "the reply carries the new number")
    check(steps() == count + 1, cmd .. " is one undo step")
    app.undo()
    same(snap(id), now, "one undo takes back " .. cmd)
    app.redo()
  end
  local count = steps()
  call("color_mode", { sprite = id, mode = "gray", change = changeOf(id) })
  check(steps() == count, "a mode the sprite has adds no undo step")
end)

case("read adds the sprite as it is right after the change, and nothing when the change is refused", function()
  local id = call("new_sprite", { width = 4, height = 1 }).spriteId
  dot(id, 0, "first")
  for _, request in ipairs({
    { "commit", {
      label = "grow", writes = {}, tiles = { tilesets = {}, maps = {} },
      ops = { { op = "canvas.resize", width = 5, height = 1, x = 0, y = 0 } },
    } },
    { "palette", { colors = { "#00000000", "#ff0000ff" } } },
    { "color_mode", { mode = "gray" } },
    { "history", { action = "undo" } },
  }) do
    local cmd, args = request[1], request[2]
    args.sprite, args.read = id, true
    local r, blobs = call(cmd, args)
    local now, bytes = call("snapshot", { sprite = id, tiles = true })
    same(r.snapshot, now, cmd)
    same(blobs, bytes, cmd .. " pixels")
  end
  local r, blobs = call("palette", { sprite = id, change = 1, colors = { "#000000ff" }, read = true })
  check(r.reason == "stale" and r.snapshot == nil and #blobs == 0, "a refused change sends no sprite")
end)

case("new frames of a background layer come filled, and the reply shows them", function()
  for _, mode in ipairs({ "rgb", "gray", "indexed" }) do
    local id = call("new_sprite", { width = 2, height = 1, colorMode = mode }).spriteId
    if mode == "indexed" then call("palette", { sprite = id, colors = { "#000000", "#ff0000" } }) end
    app.command.BackgroundFromLayer()
    for i, op in ipairs({
      { op = "frames.insert", at = 1, count = 1, durations = { 100 } },
      { op = "frames.set", count = 3, durations = { 100, 100, 100 } },
    }) do
      local r, blobs = call("commit", { sprite = id, label = "frames", ops = { op }, writes = {}, read = true })
      check(celBytes({ result = r.snapshot, blobs = blobs }, "Background", i), mode .. " " .. op.op)
    end
  end
end)

case("an error inside a commit rolls back everything and keeps the redo steps and the number", function()
  local id = call("new_sprite", { width = 4, height = 1 }).spriteId
  local sprite = app.activeSprite
  dot(id, 0, "first")
  dot(id, 1, "second")
  app.undo()
  local before, number = snap(id), changeOf(id)
  local r = call("commit", { sprite = id, change = number, label = "bad", writes = {}, ops = {
    { op = "palette.append", colors = { "#123456ff" } }, { op = "canvas.resize", width = 2, height = 1, x = 0, y = 0 },
    { op = "layer.remove", path = "missing" },
  } })
  check(r.reason == "structure", "refused")
  same(snap(id), before, "rolled back")
  local history = sprite.undoHistory
  check(history.undoSteps == 1 and history.redoSteps == 1, "undo and redo steps kept")
  check(changeOf(id) == number, "the same number")
end)

case("a cel past the canvas edge comes whole with the snapshot; a crop cuts it, growing shows it", function()
  local id = call("new_sprite", { width = 4, height = 1 }).spriteId
  local sprite = app.activeSprite
  local img = Image(4, 1)
  img.bytes = rgbaCanvas(4, 1, { { 0, 0, RED }, { 3, 0, BLUE } })
  sprite:newCel(sprite.layers[1], 1, img, Point(2, 0))
  local s = snap(id)
  same(s.result.cels[1].over.rect, { 2, 0, 4, 1 }, "its place")
  check(s.blobs[s.result.cels[1].over.blob + 1] == img.bytes, "its whole image")
  call("commit", { sprite = id, label = "grow", writes = {}, ops = { { op = "canvas.resize", width = 8, height = 1, x = 0, y = 0 } } })
  s = snap(id)
  check(s.result.cels[1].over == nil, "inside the canvas now")
  check(celBytes(s, "Layer 1", 0) == rgbaCanvas(8, 1, { { 2, 0, RED }, { 5, 0, BLUE } }), "the hidden pixel shows")
end)

case("canvas.resize keeps linked cels linked and a background layer full", function()
  local id = call("new_sprite", { width = 4, height = 1 }).spriteId
  local sprite = app.activeSprite
  local layer = sprite.layers[1]
  dot(id, 1, "px")
  sprite:newEmptyFrame(2)
  app.range.layers = { layer }
  app.range.frames = { sprite.frames[1], sprite.frames[2] }
  app.command.LinkCels()
  check(layer:cel(2).image.id == layer:cel(1).image.id, "setup: linked")
  local ground = sprite:newLayer()
  ground.name = "ground"
  local img = Image(sprite.spec)
  img:clear(Color { r = 0, g = 0, b = 255, a = 255 })
  sprite:newCel(ground, 1, img, Point(0, 0))
  app.activeLayer = ground
  app.command.BackgroundFromLayer()
  local path = ground.name
  for _, size in ipairs({ { 2, -1 }, { 5, 0 } }) do
    local w, x = size[1], size[2]
    local r = call("commit", { sprite = id, label = "size", writes = {}, ops = {
      { op = "canvas.resize", width = w, height = 1, x = x, y = 0 },
    } })
    check(r.applied, "applied: " .. tostring(r.message))
    local s = snap(id)
    for f = 0, 1 do
      check(celBytes(s, "Layer 1", f) == rgbaCanvas(w, 1, { { 0, 0, RED } }), "the linked pixel on frame " .. f)
    end
    check(layer:cel(2).image.id == layer:cel(1).image.id, "still linked")
    check(ground.isBackground, "still a background layer")
    local b = ground:cel(1).bounds
    check(b.x == 0 and b.y == 0 and b.width == w and b.height == 1, "the background fills the canvas")
    check(celBytes(s, path, 0):sub(1, 4) == string.char(table.unpack(BLUE)), "its pixels stay")
  end
end)

-- Seconds on a big sprite: 20 frames of 512x512, each with its own pixels.
local function timing()
  local id = call("new_sprite", { width = 512, height = 512 }).spriteId
  local writes, blobs, durations = {}, {}, {}
  for f = 1, 20 do
    writes[f] = { layer = "Layer 1", frame = f - 1, next = f - 1 }
    blobs[f] = string.rep(string.char(f, 2, 3, 255), 512 * 512)
    durations[f] = 100
  end
  local old = changeOf(id)
  call("commit", { sprite = id, label = "fill", ops = { { op = "frames.set", count = 20, durations = durations } }, writes = writes }, blobs)
  local out = {}
  local function time(name, fn)
    local t = os.clock()
    fn()
    out[name] = os.clock() - t
  end
  local change = changeOf(id)
  local crop = { { op = "canvas.resize", width = 256, height = 256, x = 0, y = 0 } }
  time("snapshot", function() changeOf(id) end)
  time("refused", function() call("commit", { sprite = id, change = old, label = "crop", ops = crop, writes = {} }) end)
  time("crop", function() call("commit", { sprite = id, change = change, label = "crop", ops = crop, writes = {} }) end)
  app.activeSprite:close()
  return out
end

-- Aseprite's render order for cel z-index and cel opacity, one 1x1 pixel per scenario: four half-alpha layers
-- (L2 and L3 inside group G when spec.group), compared with the daemon's composite in Node.
local ZORDER = {
  { name = "flat" },
  { name = "L1 z1", z = { 1 } },
  { name = "L1 z3", z = { 3 } },
  { name = "L4 z-1", z = { [4] = -1 } },
  { name = "L2 z1, L3 z-1", z = { [2] = 1, [3] = -1 } },
  { name = "hidden L2 keeps its place", z = { 2 }, hide = { [2] = true } },
  { name = "group takes a place before its children", group = true, z = { 2 } },
  { name = "group z4", group = true, z = { 4 } },
  { name = "hidden group", group = true, hideGroup = true, z = { 3 } },
  { name = "cel opacity times layer opacity", celOpacity = { 100, [3] = 128 }, layerOpacity = { [3] = 200 } },
}
local ZCOLORS = { { 255, 0, 0, 128 }, { 0, 255, 0, 128 }, { 0, 0, 255, 128 }, { 255, 255, 0, 128 } }

local function zorderFixture()
  local out = {}
  for _, spec in ipairs(ZORDER) do
    local sprite = Sprite(1, 1)
    local L = { sprite.layers[1] }
    for i = 2, 4 do L[i] = sprite:newLayer() end
    for i = 1, 4 do L[i].name = "L" .. i end
    if spec.group then
      local g = sprite:newGroup()
      g.name = "G"
      -- One at a time: each goes on top inside the group, so L2 stays below L3.
      L[2].parent = g
      L[3].parent = g
      g.stackIndex = 2
      g.isVisible = not spec.hideGroup
    end
    -- Full lists, so the JSON has plain arrays.
    local full = { name = spec.name, group = spec.group == true, hideGroup = spec.hideGroup == true,
      z = {}, celOpacity = {}, layerOpacity = {}, visible = {} }
    for i = 1, 4 do
      full.z[i] = (spec.z or {})[i] or 0
      full.celOpacity[i] = (spec.celOpacity or {})[i] or 255
      full.layerOpacity[i] = (spec.layerOpacity or {})[i] or 255
      full.visible[i] = not (spec.hide or {})[i]
      local c = sprite:newCel(L[i], 1)
      c.image:putPixel(0, 0, Color { r = ZCOLORS[i][1], g = ZCOLORS[i][2], b = ZCOLORS[i][3], a = ZCOLORS[i][4] })
      c.zIndex, c.opacity = full.z[i], full.celOpacity[i]
      L[i].opacity, L[i].isVisible = full.layerOpacity[i], full.visible[i]
    end
    local flat = Image(sprite.spec)
    flat:drawSprite(sprite, 1)
    local px = Color(flat:getPixel(0, 0))
    out[#out + 1] = { spec = full, rgba = { px.red, px.green, px.blue, px.alpha } }
    sprite:close()
  end
  return { colors = ZCOLORS, cases = out }
end

for _, c in ipairs(cases) do
  local ok, err = pcall(c.fn)
  results[#results + 1] = { name = c.name, ok = ok, error = ok and "" or tostring(err) }
end

local frame = wire.encodeFrame({ id = 9, ok = true, result = { text = "ü\t", nested = { a = { 1, 2 } } } }, { "\0\255", "xyz" })
local f = assert(io.open(app.fs.joinPath(dir, "lua-frame.bin"), "wb"))
f:write(frame)
f:close()

local out = assert(io.open(app.params.out, "w"))
out:write(wire.encode({
  cases = results,
  sha = {
    empty = sha256.hex(""),
    abc = sha256.hex("abc"),
    long = sha256.hex(string.rep("a", 1000)),
  },
  hmac = sha256.hmacHex("token-1234567890abcd", "client|a|b"),
  hmacLongKey = sha256.hmacHex(string.rep("k", 100), "server|b|a"),
  blend = blendFixture(),
  zorder = zorderFixture(),
  timing = timing(),
}))
out:close()

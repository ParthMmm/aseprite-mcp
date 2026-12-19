-- Runs inside `aseprite -b`. Params: ext (extension dir), dir (scratch dir), out (result JSON path).
-- aseprite-tiles.test.ts wrote one scenario per <name>.json with the daemon's commit frames (<name>-<i>.bin).
-- Each scenario starts from a new sprite, applies the frames with handlers.lua, checks they undo as one step each,
-- then saves the sprite and its snapshot (with tiles) for the Node side to compare.

local ext, dir = app.params.ext, app.params.dir
local function module(name) return dofile(app.fs.joinPath(ext, name .. ".lua")) end
local H, wire = module("handlers"), module("plugin")

local function read(path)
  local f = assert(io.open(path, "rb"))
  local data = f:read("a")
  f:close()
  return data
end

local function write(path, data)
  local f = assert(io.open(path, "wb"))
  f:write(data)
  f:close()
end

local MODES = { rgb = ColorMode.RGB, indexed = ColorMode.INDEXED, gray = ColorMode.GRAY }

local results = {}
for _, name in ipairs(wire.decode(read(app.fs.joinPath(dir, "scenarios.json")))) do
  local meta = wire.decode(read(app.fs.joinPath(dir, name .. ".json")))
  local r = { name = name, commits = {} }
  local ok, err = pcall(function()
    local sprite = Sprite(meta.width, meta.height, MODES[meta.colorMode])
    app.activeSprite = sprite
    for i = 1, meta.commits do
      local msg, blobs = wire.decodeFrame(read(app.fs.joinPath(dir, name .. "-" .. i .. ".bin")))
      local args = msg.args
      args.sprite = nil
      local result = H.handle("commit", args, blobs)
      r.commits[i] = result
    end
    -- Each commit is one undo step: undoing them all leaves the new sprite's one image layer and no tilesets.
    for _ = 1, meta.commits do app.undo() end
    r.undone = { layers = #sprite.layers, tilesets = #sprite.tilesets }
    for _ = 1, meta.commits do app.redo() end
    local snap, blobs = H.handle("snapshot", { tiles = true })
    write(app.fs.joinPath(dir, name .. "-snap.bin"), wire.encodeFrame({ result = snap }, blobs))
    sprite:saveAs(app.fs.joinPath(dir, name .. ".aseprite"))
    sprite:close()
  end)
  r.ok, r.error = ok, ok and "" or tostring(err)
  results[#results + 1] = r
end

write(app.params.out, wire.encode({ scenarios = results }))

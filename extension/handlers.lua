-- The commands the daemon sends. Pixels cross only as Image.bytes strings: full-canvas, in the sprite's mode.

local M = { VERSION = "0.7.0" }

local STRUCTURE = "\0structure:"
local STALE = "\0stale"

local function structure(msg)
  error(STRUCTURE .. msg, 0)
end

local function fail(msg)
  error(msg, 0)
end

-- Sprite userdata wrappers are fresh on every access, so a weak table keyed by sprite never hits;
-- ids live in a list matched with the Sprite __eq metamethod instead.
local registry = {}
-- Ids start elsewhere in every run of Aseprite, so an id from before a restart finds no sprite instead of another one.
local nextId = os.time() * 100 + 1

local function sameSprite(a, b)
  local ok, same = pcall(function() return a == b end)
  return ok and same
end

-- Undo ledger. Aseprite's Lua API counts undo steps but gives no labels, so the extension records who made each
-- step: Sprite events fire "change" once per new step (fromUndo false) and once per undo or redo (fromUndo true).
-- A step made while a daemon command runs is the agent's, with that command's label; any other is the artist's.
-- Steps made before the extension watched the sprite are unknown ({}). ledgers[id].steps runs bottom to top.
local ledgers = {}
local agentLabel

-- ledgers[id].change is the sprite's change number: a new one with every undo step, undo and redo, whoever made it.
-- Changes without an undo step do not count: hiding or locking a layer, which loses no work, and another script's
-- putPixel. Numbers start at the clock, so one from before a restart never matches.
local lastChange = os.time() * 1000
local function nextChange()
  lastChange = lastChange + 1
  return lastChange
end

local function dropOldest(steps, n)
  if n <= 0 then return steps end
  local kept = {}
  for i = n + 1, #steps do kept[#kept + 1] = steps[i] end
  return kept
end

-- Aseprite's undo limit drops the oldest steps without an event, so the counts win over the ledger.
local function reconcile(ledger, sprite)
  local h = sprite.undoHistory
  local total = h.undoSteps + h.redoSteps
  local steps = dropOldest(ledger.steps, #ledger.steps - total)
  if #steps < total then
    local padded = {}
    for i = 1, total - #steps do padded[i] = {} end
    for _, step in ipairs(steps) do padded[#padded + 1] = step end
    steps = padded
  end
  ledger.steps, ledger.top = steps, h.undoSteps
end

local function watch(sprite, id)
  local ledger = { steps = {}, top = 0, change = nextChange() }
  ledgers[id] = ledger
  reconcile(ledger, sprite)
  sprite.events:on("change", function(ev)
    ledger.change = nextChange()
    local top = sprite.undoHistory.undoSteps
    if not ev.fromUndo then
      local steps = dropOldest(ledger.steps, ledger.top + 1 - top)
      for i = #steps, top, -1 do steps[i] = nil end
      for i = #steps + 1, top - 1 do steps[i] = {} end
      steps[top] = agentLabel and { agent = true, label = agentLabel } or { agent = false, time = os.date("%H:%M:%S") }
      ledger.steps = steps
    end
    ledger.top = top
  end)
end

local function spriteId(sprite)
  for _, entry in ipairs(registry) do
    if sameSprite(entry.sprite, sprite) then return entry.id end
  end
  local id = nextId
  nextId = nextId + 1
  registry[#registry + 1] = { sprite = sprite, id = id }
  watch(sprite, id)
  return id
end

local function changeOf(sprite)
  return ledgers[spriteId(sprite)].change
end

-- The first step inside every transaction: args.change is the number of the state the daemon worked its change out
-- on. Older daemons send none.
local function checkChange(sprite, args)
  if args.change ~= nil and args.change ~= changeOf(sprite) then fail(STALE) end
end

local function openSprites()
  local live = {}
  for _, s in ipairs(app.sprites) do
    live[#live + 1] = { sprite = s, id = spriteId(s) }
  end
  registry = live
  return live
end

local function nameOf(sprite)
  return app.fs.fileName(sprite.filename)
end

-- The sprite's file, or nil. A name without a folder (a new sprite's title) is never a file, even when
-- Aseprite's working folder holds a file of that name.
local function fileOf(sprite)
  local f = sprite.filename
  if app.fs.filePath(f) ~= "" and app.fs.isFile(f) then return f end
end

local function resolve(ref)
  if ref == nil then
    local active = app.activeSprite or fail("No active sprite.")
    spriteId(active)
    return active
  end
  for _, entry in ipairs(openSprites()) do
    if entry.id == ref or nameOf(entry.sprite) == ref then return entry.sprite end
  end
  fail("No open sprite '" .. tostring(ref) .. "'.")
end

local MODE_NAMES = {
  [ColorMode.RGB] = "rgb",
  [ColorMode.INDEXED] = "indexed",
  [ColorMode.GRAY] = "gray",
}
local MODES = { rgb = ColorMode.RGB, indexed = ColorMode.INDEXED, gray = ColorMode.GRAY }
local BYTES_PER_PIXEL = { rgb = 4, gray = 2, indexed = 1 }

local BLEND_NAMES, BLEND_MODES = {}, {}
for _, k in ipairs({
  "NORMAL", "MULTIPLY", "SCREEN", "OVERLAY", "DARKEN", "LIGHTEN", "COLOR_DODGE", "COLOR_BURN", "HARD_LIGHT",
  "SOFT_LIGHT", "DIFFERENCE", "EXCLUSION", "HUE", "SATURATION", "COLOR", "LUMINOSITY", "ADDITION", "SUBTRACT",
  "DIVIDE",
}) do
  BLEND_NAMES[BlendMode[k]] = k:lower()
  BLEND_MODES[k:lower()] = BlendMode[k]
end

local DIRECTIONS = {
  forward = AniDir.FORWARD, reverse = AniDir.REVERSE, pingpong = AniDir.PING_PONG,
  pingpong_reverse = AniDir.PING_PONG_REVERSE,
}
local DIRECTION_NAMES = {}
for name, dir in pairs(DIRECTIONS) do DIRECTION_NAMES[dir] = name end

local function modeOf(sprite)
  return MODE_NAMES[sprite.colorMode] or fail("Unsupported colour mode in '" .. nameOf(sprite) .. "'.")
end

local function blankBytes(sprite)
  local fill = sprite.colorMode == ColorMode.INDEXED and string.char(sprite.transparentColor) or "\0"
  return string.rep(fill, sprite.width * sprite.height * BYTES_PER_PIXEL[modeOf(sprite)])
end

local function canvasBytes(sprite, cel, blank)
  if not cel then return nil end
  local pos = cel.position
  local img = cel.image
  if pos.x == 0 and pos.y == 0 and img.width == sprite.width and img.height == sprite.height then
    return img.bytes
  end
  local canvas = Image(sprite.spec)
  canvas.bytes = blank or blankBytes(sprite)
  canvas:drawImage(img, pos, 255, BlendMode.SRC)
  return canvas.bytes
end

-- Bottom to top; a group follows its children, as in Aseprite's own flattened order.
local function layerList(sprite)
  local out = {}
  local function walk(layers, prefix)
    for _, layer in ipairs(layers) do
      local path = prefix .. layer.name
      if layer.isGroup then walk(layer.layers, path .. "/") end
      out[#out + 1] = { layer = layer, path = path }
    end
  end
  walk(sprite.layers, "")
  return out
end

local function findLayer(sprite, path)
  for _, entry in ipairs(layerList(sprite)) do
    if entry.path == path then return entry.layer end
  end
end

local function needLayer(sprite, path)
  return findLayer(sprite, path) or structure("layer '" .. tostring(path) .. "' does not exist")
end

local function hexColor(c)
  return string.format("#%02x%02x%02x%02x", c.red, c.green, c.blue, c.alpha)
end

local function paletteOf(sprite)
  local out = {}
  local source = sprite.palettes[1]
  for i = 0, #source - 1 do out[#out + 1] = hexColor(source:getColor(i)) end
  return out
end

local function parseColor(hex)
  local h = tostring(hex):gsub("^#", "")
  if #h == 6 then h = h .. "ff" end
  if not h:match("^%x%x%x%x%x%x%x%x$") then structure("bad colour '" .. tostring(hex) .. "'") end
  local r, g, b, a = tonumber(h:sub(1, 2), 16), tonumber(h:sub(3, 4), 16), tonumber(h:sub(5, 6), 16), tonumber(h:sub(7, 8), 16)
  return Color { r = r, g = g, b = b, a = a }
end

local CLEAR = "#00000000"

-- A layer's or cel's user data: color when set, data when not empty.
local function putUserData(out, obj)
  local color = hexColor(obj.color)
  if color ~= CLEAR then out.color = color end
  if obj.data ~= "" then out.data = obj.data end
end

local function setUserData(obj, op)
  if op.color ~= nil then obj.color = parseColor(op.color) end
  if op.data ~= nil then obj.data = tostring(op.data) end
end

local function spriteInfo(sprite)
  return { spriteId = spriteId(sprite), name = nameOf(sprite), width = sprite.width, height = sprite.height }
end

-- sprite id -> the daemon instance that made the sprite (new_sprite, duplicate). Ids are never reused while the
-- extension runs, and a restarted daemon sends a new owner, so close only skips the unsaved check for its own sprites.
local owners = {}

local function checkName(name)
  if name == nil then return end
  if type(name) ~= "string" or name == "" or name:find("[/\\]") then
    fail("A sprite name must be a file name without a folder, got '" .. tostring(name) .. "'.")
  end
end

-- Creates a sprite with `make`, which Aseprite makes active; activate = false gives the artist's sprite back.
local function created(args, make)
  checkName(args.name)
  local active = app.activeSprite
  local sprite = make()
  if args.name ~= nil then sprite.filename = args.name end
  if args.activate == false and active then app.activeSprite = active end
  local info = spriteInfo(sprite)
  if type(args.owner) == "string" then owners[info.spriteId] = args.owner end
  info.sprite = true
  return info
end

local handlers = {}

function handlers.new_sprite(args)
  local mode = MODES[args.colorMode or "rgb"] or fail("Unknown colour mode '" .. tostring(args.colorMode) .. "'.")
  return created(args, function()
    local sprite = Sprite(args.width, args.height, mode)
    app.activeSprite = sprite
    return sprite
  end)
end

-- Aseprite's own exact copy: layers, groups, frames, tags, slices, palette, cels and their properties. The copy
-- is named like Aseprite's Duplicate Sprite ("hero Copy.aseprite") and has no file until it is saved.
function handlers.duplicate(args)
  local source = resolve(args.sprite)
  return created(args, function()
    local sprite = Sprite(source)
    if args.name == nil then
      local name = nameOf(source)
      local title, ext = name:match("^(.*)(%.[^.]*)$")
      sprite.filename = (title or name) .. " Copy" .. (ext or "")
    end
    return sprite
  end)
end

-- Sprite:close() never asks to save. A sprite with unsaved changes, or with edits the daemon has not committed
-- (pending), closes only when this daemon made it or the daemon passes discard.
function handlers.close(args)
  if args.sprite == nil then fail("close needs a sprite id.") end
  local sprite = resolve(args.sprite)
  local id = spriteId(sprite)
  local owned = type(args.owner) == "string" and owners[id] == args.owner
  if (sprite.isModified or args.pending) and not owned and not args.discard then
    local what = sprite.isModified and "unsaved changes" or "uncommitted edits"
    fail("close: '" .. nameOf(sprite) .. "' has " .. what .. ". Save it first, or pass { discard: true } to lose them.")
  end
  sprite:close()
  owners[id] = nil
  ledgers[id] = nil
  openSprites()
  return { closed = id }
end

local function openFile(path)
  if type(path) ~= "string" or not app.fs.isFile(path) then fail("File not found: " .. tostring(path)) end
  for _, entry in ipairs(openSprites()) do
    if entry.sprite.filename == path then return entry.sprite, false end
  end
  return app.open(path) or fail("Aseprite could not open " .. path), true
end

-- copy = true opens an unsaved copy with no file (named like the file), so saving it never writes over a backup.
function handlers.open(args)
  local path = args.path
  local sprite, opened = openFile(path)
  if args.copy then
    local source = sprite
    sprite = Sprite(source)
    sprite.filename = app.fs.fileName(path)
    if opened then source:close() end
  end
  app.activeSprite = sprite
  return spriteInfo(sprite)
end

-- The snapshot of a file, read without leaving it open or changing the artist's active sprite.
function handlers.read_file(args)
  local active = app.activeSprite
  local sprite, opened = openFile(args.path)
  local id = spriteId(sprite)
  local ok, result, blobs = pcall(handlers.snapshot, { sprite = id, tiles = args.tiles })
  if opened then
    sprite:close()
    ledgers[id] = nil
  end
  if active then app.activeSprite = active end
  if not ok then error(result, 0) end
  return result, blobs
end

function handlers.save(args)
  local sprite = resolve(args.sprite)
  local path = args.path
  if path == nil then
    path = fileOf(sprite) or fail("The sprite has never been saved; pass a path.")
  end
  sprite:saveAs(path)
  return { saved = path, copy = false }
end

-- Copies the sprite to `path` without activating it or touching its file name or dirty state.
function handlers.backup(args)
  if args.sprite == nil then fail("backup needs a sprite id.") end
  local sprite = resolve(args.sprite)
  local active = app.activeSprite
  sprite:saveCopyAs(args.path)
  -- saveCopyAs switches the active sprite to the one it saves.
  if active then app.activeSprite = active end
  return { saved = args.path, copy = true }
end

function handlers.sprites(args)
  if args.select ~= nil then app.activeSprite = resolve(args.select) end
  local active = app.activeSprite
  local result = { sprites = {} }
  for _, entry in ipairs(openSprites()) do
    local s = entry.sprite
    local isActive = active ~= nil and sameSprite(s, active)
    if isActive then result.active = entry.id end
    result.sprites[#result.sprites + 1] = {
      id = entry.id, name = nameOf(s), width = s.width, height = s.height, frames = #s.frames, active = isActive,
    }
  end
  return result
end

-- The selection's shape as rows over its bounds ("#" selected, "." not), or nil for a plain rectangle.
local function selectionMask(sel)
  local b = sel.bounds
  local outside = Selection(b)
  outside:subtract(sel)
  if outside.isEmpty then return nil end
  local rows, row = {}, {}
  for y = b.y, b.y + b.height - 1 do
    for x = b.x, b.x + b.width - 1 do row[x - b.x + 1] = sel:contains(x, y) and "#" or "." end
    rows[#rows + 1] = table.concat(row)
  end
  return rows
end

function handlers.snapshot(args)
  local sprite = resolve(args.sprite)
  local info = {
    id = spriteId(sprite), name = nameOf(sprite), width = sprite.width, height = sprite.height,
    colorMode = modeOf(sprite), transparentIndex = sprite.transparentColor, change = changeOf(sprite),
  }
  info.path = fileOf(sprite)

  local palette = paletteOf(sprite)

  local blank = blankBytes(sprite)
  local layers, cels, blobs = {}, {}, {}
  local tilesets, tilemaps = {}, {}
  -- Tile images and cells go only to a daemon that asks, so older daemons see the reply they know.
  local function tilesetIndex(ts)
    for i, t in ipairs(tilesets) do
      if t.ts == ts then return i - 1 end
    end
    local entry = { grid = { ts.grid.tileSize.width, ts.grid.tileSize.height }, origin = { ts.grid.origin.x, ts.grid.origin.y }, tiles = {} }
    for i = 1, #ts - 1 do
      blobs[#blobs + 1] = ts:tile(i).image.bytes
      entry.tiles[i] = #blobs - 1
    end
    tilesets[#tilesets + 1] = { ts = ts, entry = entry }
    return #tilesets - 1
  end
  for _, entry in ipairs(layerList(sprite)) do
    local layer = entry.layer
    local l = {
      path = entry.path, visible = layer.isVisible, opacity = layer.opacity or 255,
      blend = BLEND_NAMES[layer.blendMode] or "normal", group = layer.isGroup,
    }
    -- Flags go only when set, so older daemons see the reply they know.
    if layer.isTilemap then l.tilemap = true end
    if layer.isReference then l.reference = true end
    if layer.isBackground then l.background = true end
    if not layer.isEditable then l.locked = true end
    putUserData(l, layer)
    layers[#layers + 1] = l
    if layer.isTilemap and args.tiles then
      l.tileset = tilesetIndex(layer.tileset)
      for f = 1, #sprite.frames do
        local cel = layer:cel(f)
        if cel then
          blobs[#blobs + 1] = cel.image.bytes
          local t = {
            layer = entry.path, frame = f - 1, x = cel.position.x, y = cel.position.y, cols = cel.image.width,
            rows = cel.image.height, blob = #blobs - 1,
          }
          if cel.opacity ~= 255 then t.opacity = cel.opacity end
          if cel.zIndex ~= 0 then t.z = cel.zIndex end
          putUserData(t, cel)
          tilemaps[#tilemaps + 1] = t
        end
      end
    end
    if layer.isImage and not layer.isTilemap then
      -- Linked cels share one image; `link` names the first frame of the group.
      local first, count = {}, {}
      for _, cel in ipairs(layer.cels) do
        local id = cel.image.id
        local f = cel.frameNumber - 1
        if first[id] == nil or f < first[id] then first[id] = f end
        count[id] = (count[id] or 0) + 1
      end
      for f = 1, #sprite.frames do
        local cel = layer:cel(f)
        local bytes = canvasBytes(sprite, cel, blank)
        if bytes then
          blobs[#blobs + 1] = bytes
          local c = { layer = entry.path, frame = f - 1, blob = #blobs - 1 }
          local id = cel.image.id
          if count[id] > 1 then c.link = first[id] end
          if cel.opacity ~= 255 then c.opacity = cel.opacity end
          if cel.zIndex ~= 0 then c.z = cel.zIndex end
          -- The whole image of a cel that reaches past the canvas: a crop or a write cuts what lies there.
          local b = cel.bounds
          if b.x < 0 or b.y < 0 or b.x + b.width > sprite.width or b.y + b.height > sprite.height then
            blobs[#blobs + 1] = cel.image.bytes
            c.over = { rect = { b.x, b.y, b.width, b.height }, blob = #blobs - 1 }
          end
          putUserData(c, cel)
          cels[#cels + 1] = c
        end
      end
    end
  end

  local frames = {}
  for _, frame in ipairs(sprite.frames) do frames[#frames + 1] = { duration = math.floor(frame.duration * 1000 + 0.5) } end

  local tags = {}
  for _, tag in ipairs(sprite.tags) do
    tags[#tags + 1] = {
      name = tag.name, from = tag.fromFrame.frameNumber - 1, to = tag.toFrame.frameNumber - 1,
      direction = DIRECTION_NAMES[tag.aniDir] or "forward", color = hexColor(tag.color),
    }
    -- 0 plays forever, Aseprite's default.
    if (tag.repeats or 0) > 0 then tags[#tags].repeats = tag.repeats end
  end

  -- Lua order is Aseprite's order: its sheet JSON lists slices the same way (newest first in memory, file order once reopened).
  local slices = {}
  for _, slice in ipairs(sprite.slices) do
    local b = slice.bounds
    local s = { name = slice.name, bounds = { b.x, b.y, b.width, b.height } }
    local c = slice.center
    if c then s.center = { c.x, c.y, c.width, c.height } end
    local p = slice.pivot
    if p then s.pivot = { p.x, p.y } end
    local color = hexColor(slice.color)
    if color ~= "#00000000" then s.color = color end
    if slice.data ~= "" then s.data = slice.data end
    slices[#slices + 1] = s
  end

  local result = {
    sprite = info, palette = palette, layers = layers, frames = frames, tags = tags, slices = slices, cels = cels,
  }
  if args.tiles then
    result.tilemaps = tilemaps
    result.tilesets = {}
    for i, t in ipairs(tilesets) do result.tilesets[i] = t.entry end
  end
  if not sprite.selection.isEmpty then
    local b = sprite.selection.bounds
    result.selection = { b.x, b.y, b.width, b.height }
    result.selectionMask = selectionMask(sprite.selection)
  end
  return result, blobs
end

-- Commands such as ChangePixelFormat, and app.transaction's undo step, act on the active sprite; the artist's
-- active sprite comes back after.
local function withActive(sprite, fn)
  local active = app.activeSprite
  app.activeSprite = sprite
  local ok, err = pcall(fn)
  if active then app.activeSprite = active end
  if not ok then error(err, 0) end
end

local function stepInfo(step)
  return { agent = step.agent == true, label = step.label, time = step.time }
end

local function ledgerOf(sprite)
  local ledger = ledgers[spriteId(sprite)]
  reconcile(ledger, sprite)
  return ledger
end

-- The newest undo steps first, then the steps redo would apply, at most `limit` (default 20) of each.
function handlers.undo_steps(args)
  local ledger = ledgerOf(resolve(args.sprite))
  local limit = args.limit or 20
  local undo, redo = {}, {}
  for i = ledger.top, math.max(1, ledger.top - limit + 1), -1 do undo[#undo + 1] = stepInfo(ledger.steps[i]) end
  for i = ledger.top + 1, math.min(#ledger.steps, ledger.top + limit) do redo[#redo + 1] = stepInfo(ledger.steps[i]) end
  return { undo = undo, redo = redo, undoSteps = ledger.top, redoSteps = #ledger.steps - ledger.top }
end

local function describeStep(step)
  if step.agent then return "the agent's '" .. tostring(step.label) .. "'" end
  if step.time then return "an edit the artist made at " .. step.time end
  return "an edit from before the extension watched this sprite"
end

-- Undo checks every step it would revert in the same call, so the artist cannot slip a stroke in between: a step
-- the agent did not make stops it unless args.force. app.undo acts on the active sprite; the artist's comes back.
function handlers.history(args)
  local action = args.action
  local step = (action == "undo" and app.undo) or (action == "redo" and app.redo)
    or fail("history action must be 'undo' or 'redo'.")
  local sprite = resolve(args.sprite)
  local ledger = ledgerOf(sprite)
  local available = action == "undo" and ledger.top or #ledger.steps - ledger.top
  local steps = math.min(args.steps or 1, available)
  local items = {}
  for k = 1, steps do
    local i = action == "undo" and ledger.top - k + 1 or ledger.top + k
    local s = ledger.steps[i]
    if action == "undo" and args.guard and not args.force and not s.agent then
      fail("undo: step " .. k .. " back is " .. describeStep(s) .. ", not this agent's. Pass { force: true } to undo it anyway.")
    end
    items[k] = stepInfo(s)
  end
  if steps > 0 then
    withActive(sprite, function()
      for _ = 1, steps do step() end
    end)
  end
  return { done = action, steps = steps, items = items }
end

-- map[i + 1] is the new index for old index i. Linked cels share one image, so each image is remapped once.
local function remapCels(sprite, map)
  local lut = {}
  for i = 0, 255 do
    local to = map[i + 1]
    if math.type(to) ~= "integer" or to < 0 or to > 255 then to = i end
    lut[string.char(i)] = string.char(to)
  end
  local seen, cels = {}, {}
  for _, cel in ipairs(sprite.cels) do
    local id = cel.image.id
    if not cel.layer.isTilemap and not seen[id] then
      seen[id] = true
      cels[#cels + 1] = cel
    end
  end
  for _, cel in ipairs(cels) do
    local img = cel.image
    local out = Image(img.spec)
    out.bytes = (img.bytes:gsub(".", lut))
    cel.image = out
  end
end

-- Replaces the palette as one undo step; `remap` moves indexed pixels to new indices. from = "art" builds the
-- palette from an RGB sprite's pixels with Aseprite's colour quantization instead.
function handlers.palette(args)
  local sprite = resolve(args.sprite)
  if args.from == "art" then
    if sprite.colorMode ~= ColorMode.RGB then fail("A palette from the art needs an RGB sprite.") end
    local max = math.tointeger(args.max) or 256
    withActive(sprite, function()
      app.transaction("MCP: palette", function()
        checkChange(sprite, args)
        app.command.ColorQuantization { ui = false, maxColors = max, withAlpha = true }
      end)
    end)
    return { palette = paletteOf(sprite), change = changeOf(sprite) }
  end
  local colors = args.colors
  if type(colors) ~= "table" or #colors < 1 or #colors > 256 then fail("palette needs 1 to 256 colours.") end
  local parsed = {}
  for i, hex in ipairs(colors) do
    local ok, c = pcall(parseColor, hex)
    if not ok then fail("Bad colour '" .. tostring(hex) .. "'.") end
    parsed[i] = c
  end
  withActive(sprite, function()
    app.transaction("MCP: palette", function()
      checkChange(sprite, args)
      local p = Palette(#parsed)
      for i, c in ipairs(parsed) do p:setColor(i - 1, c) end
      sprite:setPalette(p)
      if type(args.remap) == "table" and sprite.colorMode == ColorMode.INDEXED then remapCels(sprite, args.remap) end
    end)
  end)
  return { palette = paletteOf(sprite), change = changeOf(sprite) }
end

local DITHERS = { none = "none", ordered = "ordered", error = "error-diffusion" }

-- Aseprite's own colour mode change: indexed maps every pixel to the nearest palette colour.
function handlers.color_mode(args)
  local sprite = resolve(args.sprite)
  if not MODES[args.mode] then fail("Unknown colour mode '" .. tostring(args.mode) .. "'.") end
  local dither = DITHERS[args.dither or "none"] or fail("Unknown dither '" .. tostring(args.dither) .. "'.")
  if modeOf(sprite) ~= args.mode then
    withActive(sprite, function()
      app.transaction("MCP: colour mode", function()
        checkChange(sprite, args)
        app.command.ChangePixelFormat { ui = false, format = args.mode, dithering = dither }
      end)
    end)
  else
    checkChange(sprite, args)
  end
  if modeOf(sprite) ~= args.mode then fail("Aseprite did not change the colour mode to " .. args.mode .. ".") end
  return { colorMode = modeOf(sprite), change = changeOf(sprite) }
end

local ops = {}

-- Moves a layer to the top of `parent` (a group or the sprite), then under `below` when given.
local function place(layer, parent, below)
  layer.parent = parent
  layer.stackIndex = #parent.layers
  if below then layer.stackIndex = below.stackIndex end
end

local function parentPath(path)
  return tostring(path):match("^(.*)/[^/]+$") or ""
end

local function needGroup(sprite, path)
  local group = needLayer(sprite, path)
  if not group.isGroup then structure("layer '" .. path .. "' is not a group") end
  return group
end

ops["layer.add"] = function(sprite, op)
  if findLayer(sprite, op.path) then structure("layer '" .. op.path .. "' already exists") end
  local home, name = parentPath(op.path), tostring(op.path):match("[^/]+$")
  local parent = home == "" and sprite or needGroup(sprite, home)
  local below = op.below ~= nil and needLayer(sprite, op.below) or nil
  if below and parentPath(op.below) ~= home then
    structure("layer '" .. op.below .. "' is not inside '" .. home .. "'")
  end
  local layer
  if op.tilemap then
    -- Only the New Layer command makes a tilemap layer and its tileset. It puts the layer above the active one.
    local active = app.activeLayer
    app.command.NewLayer { tilemap = true, gridBounds = Rectangle(0, 0, op.tilemap.grid[1], op.tilemap.grid[2]) }
    layer = app.activeLayer
    if not layer or not layer.isTilemap then structure("Aseprite did not make tilemap layer '" .. op.path .. "'") end
    if active then app.activeLayer = active end
    layer.name = name
    place(layer, parent, below)
    return
  end
  layer = op.group and sprite:newGroup() or sprite:newLayer()
  layer.name = name
  if below or home ~= "" then place(layer, parent, below) end
end

ops["layer.set"] = function(sprite, op)
  local layer = needLayer(sprite, op.path)
  if op.visible ~= nil then layer.isVisible = op.visible end
  if op.opacity ~= nil then
    if layer.isGroup then structure("group '" .. op.path .. "' has no opacity") end
    layer.opacity = op.opacity
  end
  if op.blend ~= nil then
    layer.blendMode = BLEND_MODES[op.blend] or structure("unknown blend mode '" .. tostring(op.blend) .. "'")
  end
  if op.locked ~= nil then layer.isEditable = not op.locked end
  setUserData(layer, op)
  if op.rename ~= nil then layer.name = op.rename end
end

-- parent "" is the top level; below, when given, must be inside parent.
ops["layer.move"] = function(sprite, op)
  local path, home = tostring(op.path), op.parent or ""
  local layer = needLayer(sprite, path)
  if home == path or home:sub(1, #path + 1) == path .. "/" then
    structure("cannot move '" .. path .. "' into itself")
  end
  local parent = home == "" and sprite or needGroup(sprite, home)
  local below = op.below ~= nil and needLayer(sprite, op.below) or nil
  if op.below == path then structure("cannot move '" .. path .. "' below itself") end
  if below and parentPath(op.below) ~= home then
    structure("layer '" .. op.below .. "' is not inside '" .. home .. "'")
  end
  local name = path:match("[^/]+$")
  local target = home == "" and name or home .. "/" .. name
  if target ~= path and findLayer(sprite, target) then structure("layer '" .. target .. "' already exists") end
  place(layer, parent, below)
end

ops["layer.remove"] = function(sprite, op)
  sprite:deleteLayer(needLayer(sprite, op.path))
end

ops["frames.set"] = function(sprite, op)
  local count = op.count
  if math.type(count) == nil or count < 1 or count ~= math.floor(count) then structure("frame count must be >= 1") end
  local durations = op.durations or {}
  if #durations ~= count then structure("frames.set needs one duration per frame") end
  while #sprite.frames < count do sprite:newEmptyFrame(#sprite.frames + 1) end
  while #sprite.frames > count do sprite:deleteFrame(#sprite.frames) end
  for i, ms in ipairs(durations) do sprite.frames[i].duration = ms / 1000 end
end

local function frameRange(sprite, op, last)
  local at, count = op.at, op.count
  if math.type(at) ~= "integer" or math.type(count) ~= "integer" or count < 1 or at < 0 or at > last then
    structure(string.format("%s: frame %s count %s is outside the %d frames", op.op, tostring(at), tostring(count), #sprite.frames))
  end
  return at, count
end

-- Empty frames before `at`; Aseprite grows a tag that ends on frame at - 1 and shifts later tags.
ops["frames.insert"] = function(sprite, op)
  local at, count = frameRange(sprite, op, #sprite.frames)
  local durations = op.durations or {}
  if #durations ~= count then structure("frames.insert needs one duration per new frame") end
  for i = 1, count do
    local frame = sprite:newEmptyFrame(at + i)
    frame.duration = durations[i] / 1000
  end
end

-- Aseprite shrinks the tags that held the removed frames and drops a tag left with none.
ops["frames.remove"] = function(sprite, op)
  local at, count = frameRange(sprite, op, #sprite.frames - 1)
  if at + count > #sprite.frames or count >= #sprite.frames then
    structure("frames.remove would leave no frames or remove past the last frame")
  end
  for _ = 1, count do sprite:deleteFrame(at + 1) end
end

-- The first tag with the name, as the daemon's draft finds it.
local function findTag(sprite, name)
  for _, t in ipairs(sprite.tags) do
    if t.name == name then return t end
  end
end

ops["tag.set"] = function(sprite, op)
  local n = #sprite.frames
  local from, to = op.from, op.to
  if type(from) ~= "number" or type(to) ~= "number" or from < 0 or to < from or to >= n then
    structure(string.format("tag '%s' frames %s..%s are outside 0..%d", tostring(op.name), tostring(from), tostring(to), n - 1))
  end
  local dir = DIRECTIONS[op.direction or "forward"] or structure("bad tag direction '" .. tostring(op.direction) .. "'")
  local tag = findTag(sprite, op.name)
  if tag then
    tag.fromFrame = sprite.frames[from + 1]
    tag.toFrame = sprite.frames[to + 1]
  else
    tag = sprite:newTag(from + 1, to + 1)
    tag.name = op.name
  end
  tag.aniDir = dir
  if op.color ~= nil then tag.color = parseColor(op.color) end
  if op.repeats ~= nil then tag.repeats = op.repeats end
  if op.rename ~= nil then tag.name = op.rename end
end

ops["tag.remove"] = function(sprite, op)
  sprite:deleteTag(findTag(sprite, op.name) or structure("tag '" .. tostring(op.name) .. "' does not exist"))
end

local function rect(r)
  return Rectangle(r[1], r[2], r[3], r[4])
end

-- pivot = nil stores 0,0; Aseprite's own "no pivot" value is INT_MIN, INT_MIN (SliceKey::NoPivot).
local NO_PIVOT = Point(-2147483648, -2147483648)

local function writeSlice(sprite, slice, s)
  slice = slice or sprite:newSlice(rect(s.bounds))
  slice.name = s.name
  slice.bounds = rect(s.bounds)
  slice.center = s.center and rect(s.center) or nil
  slice.pivot = s.pivot and Point(s.pivot[1], s.pivot[2]) or NO_PIVOT
  slice.color = s.color and parseColor(s.color) or Color { r = 0, g = 0, b = 0, a = 0 }
  slice.data = s.data or ""
end

-- Every target resolves before any change, so renames that swap names apply cleanly.
ops["slices.set"] = function(sprite, op)
  local function find(name)
    for _, slice in ipairs(sprite.slices) do
      if slice.name == name then return slice end
    end
    structure("slice '" .. tostring(name) .. "' does not exist")
  end
  local removed, targets = {}, {}
  for i, name in ipairs(op.remove or {}) do removed[i] = find(name) end
  for i, s in ipairs(op.set or {}) do
    if s.from ~= nil then targets[i] = find(s.from) end
  end
  for _, slice in ipairs(removed) do sprite:deleteSlice(slice) end
  for i, s in ipairs(op.set or {}) do writeSlice(sprite, targets[i], s) end
end

ops["palette.append"] = function(sprite, op)
  local target = sprite.palettes[1]
  local colors = op.colors or {}
  local start = #target
  target:resize(start + #colors)
  for i, hex in ipairs(colors) do target:setColor(start + i - 1, parseColor(hex)) end
end

-- crop keeps pixels outside the new canvas, so cels are trimmed to it: the daemon's draft drops them.
ops["canvas.resize"] = function(sprite, op)
  for _, k in ipairs({ "width", "height", "x", "y" }) do
    if type(op[k]) ~= "number" then structure("canvas.resize needs a number " .. k) end
  end
  local w, h = math.floor(op.width), math.floor(op.height)
  if w < 1 or h < 1 then structure("canvas size must be at least 1x1") end
  sprite:crop(-math.floor(op.x), -math.floor(op.y), w, h)
  local cels = {}
  for _, cel in ipairs(sprite.cels) do
    if not cel.layer.isTilemap then cels[#cels + 1] = cel end
  end
  for _, cel in ipairs(cels) do
    local b = cel.bounds
    local keep = b:intersect(Rectangle(0, 0, w, h))
    if keep.isEmpty then
      sprite:deleteCel(cel)
    elseif keep.x ~= b.x or keep.y ~= b.y or keep.width ~= b.width or keep.height ~= b.height then
      local spec = cel.image.spec
      spec.width, spec.height = keep.width, keep.height
      local trimmed = Image(spec)
      trimmed:drawImage(cel.image, Point(b.x - keep.x, b.y - keep.y), 255, BlendMode.SRC)
      cel.image = trimmed
      cel.position = Point(keep.x, keep.y)
    end
  end
end

local function blobAt(blobs, index, size)
  if index == nil then return nil end
  local blob = blobs[index + 1] or fail("Blob " .. tostring(index) .. " is missing from the frame.")
  if #blob ~= size then fail(string.format("Blob %d has %d bytes; the canvas needs %d.", index, #blob, size)) end
  return blob
end

-- The canvas bytes trimmed to their content, or nil when nothing is drawn.
local function trimmedImage(sprite, bytes)
  if bytes == nil then return nil end
  local whole = Image(sprite.spec)
  whole.bytes = bytes
  local box = whole:shrinkBounds(sprite.colorMode == ColorMode.INDEXED and sprite.transparentColor or 0)
  if box.isEmpty then return nil end
  local spec = sprite.spec
  spec.width, spec.height = box.width, box.height
  local trimmed = Image(spec)
  trimmed:drawImage(whole, Point(-box.x, -box.y), 255, BlendMode.SRC)
  return trimmed, Point(box.x, box.y)
end

-- Keeps the cel and its opacity, z-index and user data. Writing a linked cel writes every frame linked to it,
-- as Aseprite's own pencil and eraser do: new pixels show in all of them, and clearing it deletes all of them.
-- `unlink` gives this frame its own cel instead.
local function writeCel(sprite, layer, frame, bytes, unlink)
  local old = layer:cel(frame)
  local image, position = trimmedImage(sprite, bytes)
  if old and not unlink then
    if image then
      old.image = image
      old.position = position
      return
    end
    local id, linked = old.image.id, {}
    for _, cel in ipairs(layer.cels) do
      if cel.image.id == id then linked[#linked + 1] = cel end
    end
    for _, cel in ipairs(linked) do sprite:deleteCel(cel) end
    return
  end
  local keep = old and { opacity = old.opacity, zIndex = old.zIndex, data = old.data, color = old.color }
  if old then sprite:deleteCel(old) end
  if not image then return end
  local cel = sprite:newCel(layer, frame, image, position)
  if keep then cel.opacity, cel.zIndex, cel.data, cel.color = keep.opacity, keep.zIndex, keep.data, keep.color end
end

-- Write indexes whose cel shares its image with another write that brings different pixels.
local function splitLinks(targets, nexts)
  local groups, split = {}, {}
  for i, t in ipairs(targets) do
    local cel = t.layer:cel(t.frame)
    if cel then
      local id = cel.image.id
      local g = groups[id]
      if g == nil then
        groups[id] = { bytes = nexts[i] or false, writes = { i } }
      else
        g.writes[#g.writes + 1] = i
        if (nexts[i] or false) ~= g.bytes then g.split = true end
      end
    end
  end
  for _, g in pairs(groups) do
    if g.split then
      for _, i in ipairs(g.writes) do split[i] = true end
    end
  end
  return split
end

local function tilemapLayer(byPath, path)
  local layer = byPath[path] or structure("layer '" .. tostring(path) .. "' does not exist")
  if not layer.isTilemap then structure("layer '" .. path .. "' is not a tilemap layer") end
  return layer
end

-- Tileset tiles first, so the cells can name tiles the commit adds. Each write carries what the daemon saw
-- (base); a tile or cel the artist changed since is a structure failure, and nothing applies.
local function applyTiles(sprite, tiles, byPath, blobs)
  for _, t in ipairs(tiles.tilesets or {}) do
    local ts = tilemapLayer(byPath, t.layer).tileset
    for _, w in ipairs(t.tiles) do
      local same
      if w.base == nil then same = w.index >= #ts else same = w.index < #ts and ts:tile(w.index).image.bytes == blobs[w.base + 1] end
      if not same then
        structure("tile " .. w.index .. " of '" .. t.layer .. "' changed in Aseprite after the program read it")
      end
    end
    for _, w in ipairs(t.tiles) do
      while #ts <= w.index do sprite:newTile(ts) end
      local img = Image(ts:tile(w.index).image.spec)
      img.bytes = blobs[w.next + 1]
      ts:tile(w.index).image = img
    end
  end
  for _, m in ipairs(tiles.maps or {}) do
    local layer = tilemapLayer(byPath, m.layer)
    if math.type(m.frame) ~= "integer" or m.frame < 0 or m.frame >= #sprite.frames then
      structure("frame " .. tostring(m.frame) .. " does not exist")
    end
    local cel = layer:cel(m.frame + 1)
    local b = m.base
    local same
    if cel and b then
      local img, pos = cel.image, cel.position
      same = pos.x == b.x and pos.y == b.y and img.width == b.cols and img.height == b.rows and img.bytes == blobs[b.blob + 1]
    else
      same = cel == nil and b == nil
    end
    if not same then
      structure("tiles on '" .. m.layer .. "'@" .. m.frame .. " changed in Aseprite after the program read them")
    end
    local n = m.next
    if n == nil then
      if cel then sprite:deleteCel(cel) end
    else
      local img = Image(n.cols, n.rows, ColorMode.TILEMAP)
      img.bytes = blobs[n.blob + 1]
      if cel then
        cel.image = img
        cel.position = Point(n.x, n.y)
      else
        sprite:newCel(layer, m.frame + 1, img, Point(n.x, n.y))
      end
    end
  end
end

function handlers.commit(args, blobs)
  local sprite = resolve(args.sprite)
  local writes = args.writes or {}
  local conflict
  local conflicts, current = {}, {}

  -- A conflict entry for a cel that no longer holds `base`; it carries the cel's bytes as they are now.
  local function compare(entry, now, base, blank)
    if (now or blank) == (base or blank) then return end
    if now then
      current[#current + 1] = now
      entry.blob = #current - 1
    end
    conflicts[#conflicts + 1] = entry
  end

  -- From older daemons: an op's checks name the cels it deletes; each must still hold the pixels they saw.
  local function checkDrops(op)
    if op.checks == nil then return end
    local blank = blankBytes(sprite)
    for _, c in ipairs(op.checks) do
      local layer = needLayer(sprite, c.layer)
      if math.type(c.frame) ~= "integer" or c.frame < 0 or c.frame >= #sprite.frames then
        structure("check frame " .. tostring(c.frame) .. " does not exist")
      end
      local now = layer.isImage and canvasBytes(sprite, layer:cel(c.frame + 1), blank) or nil
      compare({ check = c.id }, now, blobAt(blobs, c.base, #blank), blank)
    end
  end

  local ok, err
  local function transaction(fn)
    withActive(sprite, function() ok, err = pcall(app.transaction, "MCP: " .. tostring(args.label), fn) end)
  end
  transaction(function()
    checkChange(sprite, args)
    for _, op in ipairs(args.ops or {}) do
      local apply = ops[op.op] or structure("unknown op '" .. tostring(op.op) .. "'")
      checkDrops(op)
      apply(sprite, op)
    end
    -- After the ops, so a canvas.resize sets the size the blobs must have.
    local blank = blankBytes(sprite)

    local layersByPath = {}
    for _, entry in ipairs(layerList(sprite)) do
      layersByPath[entry.path] = entry.layer
    end
    if args.tiles then applyTiles(sprite, args.tiles, layersByPath, blobs) end
    local targets = {}
    for i, w in ipairs(writes) do
      local layer = layersByPath[w.layer] or structure("layer '" .. tostring(w.layer) .. "' does not exist")
      if not layer.isImage or layer.isTilemap then structure("layer '" .. w.layer .. "' cannot hold pixels") end
      if type(w.frame) ~= "number" or w.frame < 0 or w.frame >= #sprite.frames then
        structure("frame " .. tostring(w.frame) .. " does not exist")
      end
      targets[i] = { layer = layer, frame = w.frame + 1 }
    end

    for i, w in ipairs(writes) do
      local t = targets[i]
      compare({ write = i - 1 }, canvasBytes(sprite, t.layer:cel(t.frame), blank), blobAt(blobs, w.base, #blank), blank)
    end
    if #conflicts > 0 then
      conflict = { conflicts = conflicts, current = current }
      error("conflict", 0)
    end

    local nexts = {}
    for i, w in ipairs(writes) do nexts[i] = blobAt(blobs, w.next, #blank) end
    local split = splitLinks(targets, nexts)
    for i in ipairs(writes) do
      writeCel(sprite, targets[i].layer, targets[i].frame, nexts[i], split[i])
    end

    -- Cel properties go last, with the final layer names, so a cel this commit draws already exists.
    for _, p in ipairs(args.props or {}) do
      local layer = layersByPath[p.layer] or structure("layer '" .. tostring(p.layer) .. "' does not exist")
      local cel = layer.isImage and layer:cel((p.frame or -1) + 1)
        or structure("cel '" .. tostring(p.layer) .. "'@" .. tostring(p.frame) .. " has no pixels")
      if p.opacity ~= nil then cel.opacity = p.opacity end
      if p.z ~= nil then cel.zIndex = p.z end
      setUserData(cel, p)
    end
  end)

  if ok then
    local maps = args.tiles and args.tiles.maps or {}
    return { applied = true, label = args.label, cels = #writes + #maps, change = changeOf(sprite) }
  end
  if conflict then return { applied = false, reason = "conflict", conflicts = conflict.conflicts }, conflict.current end
  if type(err) == "string" and err:sub(1, #STRUCTURE) == STRUCTURE then
    return { applied = false, reason = "structure", message = err:sub(#STRUCTURE + 1) }
  end
  error(err, 0)
end

--- Runs one command. Returns the result table and a list of reply blobs (byte strings).
function M.handle(cmd, args, blobs)
  local h = handlers[cmd]
  if not h then fail("Unknown command '" .. tostring(cmd) .. "'") end
  -- Every undo step Aseprite adds while this runs is the agent's.
  agentLabel = (args and args.label) or cmd
  local ok, result, out = pcall(h, args or {}, blobs or {})
  agentLabel = nil
  if result == STALE then return { applied = false, reason = "stale", change = changeOf(resolve(args.sprite)) }, {} end
  if not ok then error(result, 0) end
  -- The sprite as it is right after the change, before anyone else can act.
  if args and args.read and result.reason == nil then
    result.snapshot, out = handlers.snapshot({ sprite = args.sprite, tiles = true })
  end
  return result, out or {}
end

return M

-- An 8x8 sprite for sheet export checks: frames 0 and 1 are identical, frame 2 is empty, frame 3 has pixels in
-- two corners. Tags walk (0-1) and jump (2-3).
local spr = Sprite(8, 8)
local a = spr.layers[1]
a.name = "a"
local b = spr:newLayer()
b.name = "b"
for _ = 2, 4 do
  spr:newFrame()
end
local function px(layer, f, pts, c)
  local cel = spr:newCel(layer, f)
  for _, p in ipairs(pts) do
    cel.image:drawPixel(p[1], p[2], c)
  end
end
for _, f in ipairs({ 1, 2 }) do
  px(a, f, { { 2, 2 }, { 3, 2 }, { 4, 2 }, { 2, 3 } }, Color { r = 255, g = 0, b = 0, a = 255 })
  px(b, f, { { 6, 5 } }, Color { r = 0, g = 255, b = 0, a = 255 })
end
px(a, 4, { { 0, 0 }, { 7, 7 } }, Color { r = 0, g = 0, b = 255, a = 255 })
for i = 1, 4 do
  spr.frames[i].duration = i / 10
end
spr:newTag(1, 2).name = "walk"
spr:newTag(3, 4).name = "jump"
spr:saveAs(app.params.out)

Layers, groups and blend modes
- s.layer(name, o) options: below, parent, group, tilemap (help("tiles")), visible, opacity, blend, locked, color,
  data, rename, remove, recursive. Options left out keep their value.
- s.layers() lists paths bottom to top; a group follows its children: ["body/leg", "body/arm", "body", "bg"].
- s.layer(name) takes a path: "arm" is a top-level layer, "body/arm" is inside body. It makes the layer when
  that path is new, even if "body/arm" exists. s.layer("body", { group: true }) makes a group;
  s.layer("body/arm") or s.layer("arm", { parent: "body" }) makes a layer on top inside it, and running the
  same call again finds that layer.
- Reads and drawing (s.cel, s.cels) also take a bare name for a layer inside a group when no top-level layer has
  it and exactly one layer does: s.cel("arm") is "body/arm". When several match, the call fails and lists the paths.
- Move a layer (or a whole group) into a group with { parent: "body" }, to the top level with { parent: null }, and
  under another layer with { below: "body/leg" }, which also moves it into that layer's group. The cels move with it.
  A layer already in that place stays put and nothing is staged.
- Groups have no cels: draw on the layers inside them. visible and rename work on a group; opacity does not,
  because Aseprite groups have none. In view() and export() each layer inside a group blends straight onto the
  layers below the group; a hidden group hides everything in it.
- s.layer("shade", { blend: "multiply", opacity: 160 }) sets how the layer mixes with the layers under it.
  Modes: normal, multiply, screen, overlay, darken, lighten, color_dodge, color_burn, hard_light, soft_light,
  difference, exclusion, hue, saturation, color, luminosity, addition, subtract, divide.
- Shading layer: paint one flat colour on a multiply layer to darken what is under it; screen or addition lightens.
  The base colours stay unchanged on their own layer, so you can change the shading later. Pass
  mask: { layer: "body" } so the shade stays inside the body (help("maps")).
- view() and export() draw each mode with Aseprite's own formulas, so they show what Aseprite shows.
- { remove: true } removes a layer or an empty group. A group with layers inside needs
  { remove: true, recursive: true }, which removes everything in it; or move the layers out first.
- blend, groups, moves and frame(i, { insert, remove, moveTo }) need Aseprite extension 0.4.0.
- s.layers({ info: true }) lists { path, kind, visible, locked, background, opacity, blend, color, data }. kind is
  "image", "group", "tilemap" or "reference". Drawing on a locked layer (or a layer in a locked group) throws until
  you unlock it: s.layer("body", { locked: false }). Lock it again when done if the artist locked it.
  Tilemap layers hold tiles, not pixels: help("tiles"). Reference layers stay out of view() and export(), as in
  Aseprite's export.
- s.layer("body", { color: "#ff0000", data: "hitbox" }) sets the layer's colour and user data; color null clears it.
- Cel properties: c.set({ opacity: 128, z: 1, data: "event:Step", color: "#00ff00" }) returns the cel's
  { opacity, z, color, data }; c.set() only reads them. opacity (0-255) multiplies the layer's; z draws the cel as if
  its layer were z places higher (a group counts as a place). data is free text: Unity's importer reads
  "event:Name" as an animation event. The cel must have pixels. Linked cels share opacity, colour and data.
- locked, color, data and c.set need extension 0.6.0.
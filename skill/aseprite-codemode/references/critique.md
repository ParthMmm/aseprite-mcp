Critique
- s.view({ critique: true }) shows four panels: colour, grayscale values, silhouette and true size (1x).
  Values: the shapes must read in gray; if not, the shades are too close. Silhouette: the pose must read
  as a solid shape. True size: details smaller than a pixel cluster disappear.
- s.view({ critique: { panels: ["values", "squint", "2x"] } }) picks the panels, in that order. Names: color, gray,
  values, silhouette, squint, deutan, 1x, 2x. values: OKLab lightness in 3 levels (under 1/3 dark, under 2/3 mid,
  the rest light), so the light direction, value groups and banding or pillow rings show. squint: blurred at half
  scale; a few large clusters of light and dark should still show. deutan: as a deuteranope sees it (red-green).
  2x: twice true size, as many games show sprites.
- Zoom into a detail with rect: s.view({ rect: [8, 8, 16, 16] }).
- background: "#080707" draws the app's ground colour instead of the checkerboard, in the view and in the colour and
  shaded critique panels. Use it to check that dark art still reads where it will be shown.
- Grid, rulers and onion skin: see help("view").
- Look once after the main shapes, then fix only the rows that are wrong (map with x/y). Do not view after
  every small change; each view is an image you must read.
- Style: pick one light direction, top-left by default. Avoid pure black outlines on coloured areas; outline() with
  the default selective mode derives a darker, cooler edge from each neighbour. outline({ palette: P }) keeps it on
  palette. outline({ light: [1, -1] }) faces the lighter edge to a light from the top-right ([dx, dy] points to the
  light; default [-1, -1]); outside and inside ignore it. Draw flat shapes first, then shading, then highlights,
  then outline.
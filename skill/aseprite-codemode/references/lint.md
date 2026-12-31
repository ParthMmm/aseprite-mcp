Lint
- s.lint() checks every drawable layer and frame for common accidents and returns
  { total, counts, issues }: at most 50 issues, warnings first; total and counts (per check) are before the cap.
  Each issue is { check, severity, layer, frame, at: [x, y], count, message }; sprite-wide checks have layer,
  frame and at null.
- Narrow it: s.lint({ layer: "body", frame: 0, checks: ["stray", "semi-alpha"] }). layer is a path, or a bare
  name that one layer has ("arm" for "body/arm"); groups are skipped.
- Checks (default on unless noted):
  stray: a pixel with no other pixel among its 8 neighbours (a lone dot; diagonal lines are fine).
  semi-alpha: alpha between 0 and 255, one issue per colour; pixel art uses fully opaque or clear pixels.
  off-palette: colours not in palette (an object like map's or an array of colours), one issue per colour,
    most pixels first. Runs only when you pass palette.
  orphan (off by default): a colour used by exactly one pixel in the cel; often a misclick, sometimes a highlight.
  colors (info): more than maxColors (default 32) distinct colours on one cel.
  durations (info): every frame of an animation has the same duration.
  untagged (info): frames of an animation that are in no tag.
  seam (info, off by default): a tile whose edges do not meet when it repeats. Per axis, the mean OKLab difference
    from the last column to the first (and the last row to the first) is over 1.5x that of the strongest boundary
    between two neighbouring columns (rows) inside. The message names the left and right or the top and bottom
    edges. It checks the whole cel, or each rect in tiles. A clear pixel next to an opaque one counts as black next
    to white; a tile under 3 px on an axis is skipped. A line along one edge (grout, mortar) is not a seam.
  edges (info, off by default): with tiles: [[x, y, w, h], ...] (one size), each variant tile's top and bottom rows
    and left and right columns must equal the first tile's. One issue per border that differs.
- Craft checks (info, off by default; every artist breaks them on purpose sometimes, so judge each one):
  jaggies: on the silhouette and on 1-px lines of one colour, the pixels per row (or column, when steep) must keep a
    rhythm: one run 2+ longer or shorter than both neighbours (2,2,4,2,2), a dip in a curve (6,3,1,2,1) or the one
    odd run among equal runs (2,2,1,2,2). 2,3,2,3 and 6,3,2,1 pass; end runs and chains under 4 runs are skipped.
  doubles: an L-corner on a 1-px line (a pixel whose two neighbours are across and up/down, diagonal to each
    other) makes the line look thick; a rect corner is fine. fix: ["doubles"] removes them as a normal edit and
    adds fixed (pixels removed) to the result: s.lint({ checks: ["doubles"], fix: ["doubles"] }).
  merge: a layer that touches a lower layer for 6+ px where the shown colours differ in OKLab lightness by under
    0.04: an arm that disappears into the body. Issues name the upper layer; layer: narrows to pairs with it.
  contrast: two colours on one cel that share 6+ px of border with lightness under 0.04 apart.
  banding: runs of 2+ px of two colours side by side that start and end together read as stripes; one issue per
    cel with the pair count and the longest pairs. An outline along a flat edge of its fill does not count.
  near-colors: two colours on one cel under 0.03 apart in OKLab; merge them with recolor unless the difference
    is meant.
  loop: per forward or reverse tag (the whole sprite when it has no tags), the last frame equals the first, or
    the change from the last frame to the first is over 3x the median change between frames.
- Fix, then run lint again; return only the issues you need, not the whole result, when it is long.
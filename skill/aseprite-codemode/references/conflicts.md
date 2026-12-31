Drawing together with the artist
- Your program edits a private draft. At commit, every cel you wrote is compared with what Aseprite holds now.
- If the artist changed a cel you also changed, the two edits are merged: your pixels where only you changed
  them, the artist's elsewhere; where both changed the same pixel, the artist wins. The commit entry reports
  merged (cels) and lost (your pixels the artist overrode). The merge retries at most 3 times.
- If the artist drew on a frame your program removes (frame(i, { remove }), moveTo, or setFrames with fewer
  frames), the commit still removes it. With extension 0.4.0 it adds the artist's changed pixels there to lost;
  older extensions drop them without counting.
- If the artist removed or renamed a layer you write to, the commit fails with a message; call sprite() again.
- s.changes() lists what the artist drew since you last looked (layer, frame, rect, palette, rows).
  The first call on a sprite compares against the state your first sprite() call saw.
  undo, redo, setPalette and setColorMode re-read the sprite, so changes() then misses artist edits made
  before them. Call s.changes() first if you need those edits.
- "this part" or "here": the artist's selection is s.selection(); pass rect: "selection" to any method.
  Both use the selection's bounding rect, but clear, dither, recolor, outline and rect with fill also keep to
  its exact shape, and mask: "selection" clips any drawing call to it (help("maps")).
  s.selection({ mask: true }) returns { rect, rows } with the exact shape of a lasso or magic-wand selection: one
  string per row of rect, "#" selected and "." not; null when nothing is selected. The shape and
  selection({ mask: true }) need extension 0.5.0; older extensions use the bounding rect.
- undo/redo refuse to run while you have uncommitted edits; commit first. They act on whole undo steps,
  and each of your programs is one step. await s.commit("label") ends a step early, so undo can take back less
  and those edits survive a later throw.
- s.history() lists the undo steps, newest first: { undo: [{ label, agent, time? }], redo, undoSteps, redoSteps }.
  agent is true for steps made through MCP, with the commit label ("program" when none); the artist's steps have
  label null and the time they were made. Aseprite keeps no labels for scripts, so the extension records them
  from when it first sees a sprite; older steps show as agent: false with no time.
- await s.undo(n) and s.redo(n) return { steps, items, cels, size? }: the steps (as in history), and each cel
  whose pixels changed, with its rect and pixel count. size appears when the canvas size changed.
- undo() refuses a step the agent did not make, such as the artist's stroke, and names it; s.undo({ force: true })
  or s.undo(n, { force: true }) undoes it anyway. The active sprite in Aseprite stays as it was.
- s.history() and the step check need extension 0.6.0. With an older extension, undo() refuses when the artist
  changed the sprite since the daemon last saw it, and returns no items.
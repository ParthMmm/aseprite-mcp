Files
- sprite({ open: "/abs/path.aseprite" }) opens a file; sprite({ new: [32, 32] }) creates a sprite.
  sprite({ id }) or sprite({ name }) picks an open sprite; sprites() lists them.
- sprite({ new: [32, 32], name: "hero" }) sets the new sprite's tab title (a file name without a folder; there is
  no file until you save). activate: false creates it without switching the artist's active sprite.
- const copy = await s.duplicate({ name: "hero-v2" }) copies the sprite in Aseprite: layers and groups, frames and
  durations, tags, slices, palette, colour mode, blend modes, opacity and cel properties. Pending edits of s commit
  first. Without name the copy is "<name> Copy". activate: false works as above. Use the returned handle.
- await s.close() closes the sprite in Aseprite without asking. It never commits or saves: uncommitted edits and
  unsaved changes go with it. It works when nothing is unsaved, or on a sprite this daemon made (sprite({ new }) or
  duplicate()); otherwise it throws until you save, or pass { discard: true }. The handle and its cels throw after.
- name, activate, duplicate() and close() need extension 0.5.0.
- A bare name such as "slime" or "slime.png" means the sprites folder (default ~/Pictures/aseprite-mcp).
  Other paths must be absolute (or start with ~) and inside the folders the user allowed.
- await s.save("slime") saves a new sprite there; await s.save() saves to the sprite's own file again.
  Pending edits are committed first. save("slime.png") writes one PNG per frame; s.export() writes a
  sprite sheet, its JSON and a GIF (see help("export")).
- save() returns { path, url? }. url is a download link (GET) for files in the sprites, views or inbox folder,
  on the origin the caller used; view() results and export() urls { sheet?, json?, gif? } (and each part's) have them too. Files in
  other allowed folders, such as /tmp, get no url. A remote agent fetches the url with its own auth header.
- Another machine sends a reference with POST /files?name=ref.png (raw bytes, 16 MB limit, .png .gif .jpg
  .aseprite .ase), with the same auth as /mcp. The reply's path goes to image(path) or sprite({ open }).
  The inbox keeps the newest 50 uploads.
- Checkpoints: const cp = await s.checkpoint("flat colours") commits pending edits and saves a copy of the sprite
  under that name (letters, digits, space, _ - .; the same name replaces it). It returns { name, path, time };
  s.checkpoints() lists them, newest first. await s.diff({ checkpoint: "flat colours", frame?, layer? }) counts the
  changed pixels of one frame (default 0); s.view({ compare: { checkpoint: "flat colours" } }) draws both side by
  side. await s.restore("flat colours") writes its pixels back into your draft, so the restore commits as one undo
  step; it fails and names the difference when the size, colour mode, frames or layers differ. To branch,
  sprite({ open: cp.path }) opens it as a new sprite. Checkpoints live in the daemon's checkpoints folder
  (ASEPRITE_MCP_CHECKPOINTS; "off" turns them off), one folder per sprite name: after save() gives the sprite a
  new name, or a daemon restart for a sprite never saved, s.checkpoints() no longer lists the old ones, but
  sprite({ open: cp.path }) still opens them. A checkpoint read after a daemon restart, and opening one, need
  extension 0.6.0.
- Lost work: the daemon keeps automatic backup copies a few seconds after commits (5 per sprite).
  await backups() lists them, newest first: { name (the sprite), path, time }. sprite({ open: path }) opens a
  backup or checkpoint as an unsaved copy with no file, so save it with a name. No other call reads those
  folders.
- Keep sprites small: 16x16 to 64x64 is typical pixel art.
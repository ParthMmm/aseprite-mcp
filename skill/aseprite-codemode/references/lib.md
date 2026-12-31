Saved helper code (lib / use)
- await lib("style", code) saves code as a library (a-z, 0-9, _ and -, at most 40 characters). The code is parsed
  first; a syntax error names the line and nothing is saved. lib("style") returns the source; lib() lists the names.
- A program starts with use("style") statements, one per library, at the top level with a string literal. Before the
  program runs, those libraries are put in front of it, so the functions and consts they declare are in scope.
  use(name) inside a function or with a variable fails. A library saved in this program is usable from the next one.
- A library may use("base") other libraries. Each library loads once, dependencies first; a cycle or a missing
  library fails before anything runs.
- Write libraries as function declarations and consts: function blob(c, x, y) { ... }. Pass cels in as arguments.
  A library cannot return at the top level. Do not declare a name in the program that a library already declares.
- Error lines point at the program, or name the library and its line: at paint (<library 'style'>:8:10).
- Libraries are files in ~/.config/aseprite-mcp/lib (ASEPRITE_MCP_LIB_DIR). Saving again replaces the file.
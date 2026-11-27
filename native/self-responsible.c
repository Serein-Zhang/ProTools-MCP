// Replaces itself with the given program, marked as responsible for its own
// privacy permissions. Without this, macOS attributes Accessibility access to
// whichever app started the MCP server (Claude, Codex, a terminal, ...), so one
// grant would be needed per client. With it, the helper is granted once.
//
// responsibility_spawnattrs_setdisclaim is the mechanism browsers and editors
// use for the same purpose. It is looked up at run time; if a future macOS
// removes it, the program still starts, only without the separate identity.
#include <dlfcn.h>
#include <errno.h>
#include <spawn.h>
#include <stdio.h>
#include <string.h>

extern char **environ;

int main(int argc, char **argv) {
  if (argc < 2) { fprintf(stderr, "usage: %s <program> [args...]\n", argv[0]); return 64; }
  posix_spawnattr_t attributes;
  if (posix_spawnattr_init(&attributes) != 0) return 71;
  int (*disclaim)(posix_spawnattr_t *, int) = (int (*)(posix_spawnattr_t *, int))dlsym(RTLD_DEFAULT, "responsibility_spawnattrs_setdisclaim");
  if (disclaim == NULL || disclaim(&attributes, 1) != 0) fprintf(stderr, "self-responsible: could not separate the privacy identity; continuing as a plain child\n");
  // SETEXEC makes posix_spawn behave like exec: same pid, same stdio, no wrapper left behind.
  posix_spawnattr_setflags(&attributes, POSIX_SPAWN_SETEXEC);
  int error = posix_spawn(NULL, argv[1], NULL, &attributes, argv + 1, environ);
  fprintf(stderr, "self-responsible: cannot start %s: %s\n", argv[1], strerror(error));
  return 71;
}

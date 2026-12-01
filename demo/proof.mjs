export const ready = "Checkpoint ready";

export const proof = [
  "ram=jaunt-memory-8192",
  "echo jaunt-disk-4096 >/data/jaunt-demo.txt",
  "sync",
  `echo '${ready}'`,
  "sleep 2",
  'printf "Memory restored: %s\\n" "$ram"',
  'printf "Disk restored: %s\\n" "$(cat /data/jaunt-demo.txt)"',
  "export PS1='jaunt$ '",
  "exec sh -i",
].join("\n");

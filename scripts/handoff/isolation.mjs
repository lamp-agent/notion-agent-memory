// The fixture and the protocol driver use absolute Node paths. They have no
// reason to inherit provider credentials, client homes or runtime preloads.
export function isolatedEnv(dir, env = process.env) {
  const platform = Object.fromEntries(
    Object.entries(env).filter(([k]) => /^(?:SYSTEMROOT|WINDIR|COMSPEC|PATHEXT)$/iu.test(k)),
  );
  return {
    ...platform,
    HOME: dir,
    USERPROFILE: dir,
    TMPDIR: dir,
    TMP: dir,
    TEMP: dir,
    LANG: 'C.UTF-8',
  };
}

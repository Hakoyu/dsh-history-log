// Shared test fixture for the DSH host language (0.10.0).
//
// The plugin no longer has a `language` config: its output and tool
// descriptions follow the host locale preference, which it reads from
// `settings.describe()` row `ns === 'locale'` (`value.preference`), then from
// the `configEditor` locale entry, then from the machine locale.
//
// `localeSettings(preference)` builds a fake `settings` service for a fake
// host; `withHostLocale(ctx, preference)` attaches it to an existing fake
// context by wrapping `ctx.get` (other services keep answering as before).
// Passing `undefined` models a host that has not set a preference yet.

/** A fake host `settings` service reporting `locale.preference`. */
export function localeSettings(preference) {
  const value = preference === undefined ? {} : { preference }
  return {
    describe(options) {
      if (options?.redactSecrets !== true) throw new Error('settings.describe expects { redactSecrets: true }')
      return [{ ns: 'locale', value }]
    },
  }
}

/** Give an existing fake ctx a host `settings` service with this locale preference. */
export function withHostLocale(ctx, preference = 'zh') {
  const previousGet = typeof ctx.get === 'function' ? ctx.get.bind(ctx) : () => undefined
  const settings = localeSettings(preference)
  ctx.get = (name) => (name === 'settings' ? settings : previousGet(name))
  return ctx
}

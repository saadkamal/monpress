/** php.ini for a site. No runtime imports, so it can be unit-tested. */

/**
 * php.ini entries MonPress sets over WordPress Playground's defaults (Playground adds its own disable_functions to these).
 *
 * WordPress uses its own login cookies. Session functions stay disabled even when a site overrides its PHP settings.
 */
export const SESSION_FUNCTIONS = ['session_start', 'session_regenerate_id', 'session_decode', 'session_encode', 'session_reset', 'session_create_id', 'session_gc']
export const PHP_INI_DEFAULTS: Record<string, string> = {
  disable_functions: SESSION_FUNCTIONS.join(','),
  'session.auto_start': '0',
}

/** php.ini for a site: its PHP_INI tuning over the defaults, with sessions kept off whatever the tuning disables. */
export function phpIniEntries(tuning?: string): Record<string, string> {
  const entries = { ...PHP_INI_DEFAULTS, ...(tuning ? (JSON.parse(tuning) as Record<string, string>) : {}) }
  const disabled = new Set([...(entries.disable_functions ?? '').split(','), ...SESSION_FUNCTIONS].map((name) => name.trim()).filter(Boolean))
  return { ...entries, disable_functions: [...disabled].join(','), 'session.auto_start': '0' }
}

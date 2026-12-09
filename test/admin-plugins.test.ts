import { describe, expect, it } from 'vitest'
import { permitsPluginChange, pluginAdminOperation } from '../src/admin-plugins.ts'

function ajax(action: string, plugin: string) {
  const body = new URLSearchParams({ action, plugin, slug: plugin.split('/')[0], _ajax_nonce: 'form-nonce' })
  const request = new Request('https://site.example/wp-admin/admin-ajax.php', { method: 'POST', headers: { cookie: 'session=fixture', 'content-type': 'application/x-www-form-urlencoded' } })
  return pluginAdminOperation(request, new TextEncoder().encode(body.toString()))
}

describe('wp-admin plugin change scope', () => {
  it('authorizes only the deletion selected by the administrator', async () => {
    const op = (await ajax('delete-plugin', 'redirection/redirection.php'))!
    expect(op.capability).toBe('delete_plugins')
    expect(permitsPluginChange(op, 'delete', 'redirection')).toBe(true)
    expect(permitsPluginChange(op, 'delete', 'search-filter')).toBe(false)
    expect(permitsPluginChange(op, 'save', 'redirection')).toBe(false)
  })

  it('keeps installation and updates scoped to the selected package', async () => {
    for (const action of ['install-plugin', 'update-plugin']) {
      const op = (await ajax(action, 'search-filter/search-filter.php'))!
      expect(permitsPluginChange(op, 'prepare', 'search-filter')).toBe(true)
      expect(permitsPluginChange(op, 'save', 'another-plugin')).toBe(false)
      expect(permitsPluginChange(op, 'delete', 'search-filter')).toBe(false)
    }
  })

  it('requires the update capability for a confirmed ZIP replacement', async () => {
    const request = new Request('https://site.example/wp-admin/update.php?action=upload-plugin&overwrite=update-plugin&_wpnonce=form', { headers: { cookie: 'session=fixture' } })
    expect(await pluginAdminOperation(request)).toMatchObject({ kind: 'update', capability: 'update_plugins', nonceAction: 'plugin-upload' })
    expect(await ajax('heartbeat', 'example/example.php')).toBeNull()
  })
})

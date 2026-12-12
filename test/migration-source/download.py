"""Download a package through the stock administrator UI and verify the source fixture."""
import hashlib
import http.cookiejar
import json
import os
import pathlib
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
import zipfile

base = os.environ["MONPRESS_SOURCE_ADDRESS"]
browser = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))


def post(path, data):
    return browser.open(base + path, urllib.parse.urlencode(data).encode())


browser.open(base + "/wp-login.php").read()
response = post("/wp-login.php", {
    "log": "migrationowner", "pwd": os.environ["MONPRESS_SOURCE_PASS"],
    "testcookie": 1, "redirect_to": base + "/wp-admin/",
})
assert "wp-admin" in response.url
if sys.argv[1] != "--expect-failure":
    editor = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
    editor.open(base + "/wp-login.php").read()
    editor_password = hashlib.sha256((os.environ["MONPRESS_SOURCE_PASS"] + "editor").encode()).hexdigest()
    editor.open(base + "/wp-login.php", urllib.parse.urlencode({
        "log": "migrationeditor", "pwd": editor_password, "testcookie": 1, "redirect_to": base + "/wp-admin/"
    }).encode()).read()
    try:
        editor.open(base + "/wp-admin/admin-post.php", b"action=monpress_migration_download")
        raise AssertionError("Source accepted a download from an editor")
    except urllib.error.HTTPError as error:
        assert error.code == 403 and b"An administrator must start" in error.read()
page = browser.open(base + "/wp-admin/tools.php?page=migrate-to-monpress").read().decode()
nonce = re.search(r'name="_wpnonce" value="([^"]+)"', page).group(1)
try:
    post("/wp-admin/admin-post.php", {"action": "monpress_migration_download", "_wpnonce": "invalid"})
    raise AssertionError("Source accepted an invalid download nonce")
except urllib.error.HTTPError as error:
    assert error.code == 403

expect_failure = sys.argv[1] == "--expect-failure"
try:
    response = post("/wp-admin/admin-post.php", {"action": "monpress_migration_download", "_wpnonce": nonce})
except urllib.error.HTTPError as error:
    message = re.sub(r"<[^>]*>", " ", error.read().decode())
    if expect_failure and error.code == 422 and sys.argv[2] in message:
        sys.exit(0)
    raise AssertionError(message[-600:]) from error
assert not expect_failure and response.getheader("Content-Type") == "application/zip"
assert "no-store" in response.getheader("Cache-Control")
package = pathlib.Path(sys.argv[1])
package.write_bytes(response.read())

with zipfile.ZipFile(package) as archive:
    manifest = json.loads(archive.read("migration.json"))
    assert manifest["source"]["tablePrefix"] == "dx_"
    for config in (".stylelintrc.json", ".stylelintrc-css.json", ".stylelintignore"):
        assert f"wp-content/themes/migration-journal/{config}" not in archive.namelist()
    for item in manifest["files"]:
        data = archive.read(item["path"])
        assert len(data) == item["size"] and hashlib.sha256(data).hexdigest() == item["sha256"]
    for table in manifest["tables"]:
        data = archive.read(table["rowsFile"])
        assert hashlib.sha256(data).hexdigest() == table["sha256"]
        assert len(data.splitlines()) == table["rowCount"]

    def rows(suffix):
        table = next(t for t in manifest["tables"] if t["name"] == "dx_" + suffix)
        columns = [c["name"] for c in table["columns"]]
        return [dict(zip(columns, json.loads(row))) for row in archive.read(table["rowsFile"]).splitlines()]

    ledger = next(t for t in manifest["tables"] if t["name"] == "dx_migration_ledger")
    assert next(c["default"] for c in ledger["columns"] if c["name"] == "label") == "Site's front page"
    assert rows("migration_ledger")[0]["payload"] == {"base64": "AP7/c2FmZQ=="}
    assert all(r["meta_key"] not in ("session_tokens", "_application_passwords") for r in rows("usermeta"))
    assert not any("migrate-to-monpress" in f["path"] for f in manifest["files"])
    active = next(r["option_value"] for r in rows("options") if r["option_name"] == "active_plugins")
    assert "migration-ledger" in active and "migrate-to-monpress" not in active
    print(f"Downloaded private WordPress {manifest['source']['wordpressVersion']} snapshot with "
          f"{len(manifest['tables'])} tables and {len(manifest['files'])} files.")

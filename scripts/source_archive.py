from pathlib import Path
import hashlib
import json
import subprocess
import zipfile

root = Path(__file__).resolve().parents[1]
version = json.loads((root / 'package.json').read_text())['version']
release = root / 'release' / version
release.mkdir(parents=True, exist_ok=True)
archive = release / f'Xtrend-{version}-source.zip'
excluded = {'node_modules', '.wxt', '.output', '.git', '.codegraph', '.firecrawl', '.vitest', 'test-results', 'release', 'dist-preview', '__pycache__', '.code-review-graph', '.DS_Store'}
tracked = subprocess.check_output(['git', 'ls-files', '-z'], cwd=root)
with zipfile.ZipFile(archive, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as output:
    for entry in sorted(item.decode('utf-8') for item in tracked.split(b'\0') if item):
        relative = Path(entry)
        path = root / relative
        if (
            not path.is_symlink()
            and path.is_file()
            and not any(part in excluded for part in relative.parts)
            and path.name != 'CHROMEWEBSTORE.md'
            and not (path.name == '.env' or (path.name.startswith('.env.') and path.name != '.env.example') or path.name.endswith('.local'))
        ):
            output.write(path, Path('Xtrend') / relative)

lines = []
for path in sorted(release.glob('*.zip')):
    with zipfile.ZipFile(path) as bundle:
        if bundle.testzip() is not None:
            raise RuntimeError(f'Invalid archive: {path.name}')
        if path.name != archive.name and 'manifest.json' not in bundle.namelist():
            raise RuntimeError(f'Missing manifest: {path.name}')
    lines.append(f'{hashlib.sha256(path.read_bytes()).hexdigest()}  {path.name}')
(release / 'SHA256SUMS.txt').write_text('\n'.join(lines) + '\n')
print('\n'.join(lines))

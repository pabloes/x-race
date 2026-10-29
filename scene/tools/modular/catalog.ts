/** Run with server/node_modules/.bin/tsx scene/tools/modular/catalog.ts <output.json>. */
import { writeFileSync } from 'node:fs'
import { TRACK_PARTS, partGeometry } from '../../../shared/tracks/modular'

writeFileSync(process.argv[2], JSON.stringify(TRACK_PARTS.flatMap((part) =>
  (['road', 'left', 'right', 'tunnel'] as const).map((layer) => ({
    id: part.id, layer, ...partGeometry(part.id, layer)
  }))
)))

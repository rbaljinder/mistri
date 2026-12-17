/** Local committed-preview comparison only; no hosts or generic OpenAPI proof. */
import { readDocument } from './openApiFile.js';
import { compareApiReadSpecs } from '../api/apiReadSpecCompare.js';
import { compareApiOpenApiDocuments } from '../api/apiOpenApiDocument.js';

function composed(value: unknown) {
  return value !== null && typeof value === 'object' && 'x-mistri-document' in value && value['x-mistri-document'] === 'app-api';
}

export async function compareOpenApiFiles(previous: string, current: string) {
  const before = await readDocument(previous, 'previous');
  const after = await readDocument(current, 'current');
  try {
    if (composed(before) || composed(after)) return compareApiOpenApiDocuments(before, after);
    return compareApiReadSpecs(before, after);
  } catch {
    throw new Error('OpenAPI comparison: files must contain supported Mistri API documents without remote references.');
  }
}

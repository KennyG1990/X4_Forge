import type { BulkTransformOperation, BulkTransformOperationRule, BulkTransformRule } from './bulkCorpusTransform';
import { fnvHash } from './workspaceIdentity';

export const BULK_RECIPE_MAX_BYTES = 2 * 1024 * 1024;
export const BULK_RECIPE_MAX_OPERATIONS = 16;
export const BULK_RECIPE_SCHEMA_VERSION = 'x4forge.bulk-transform-recipe.v1';

const schemaVersion = BULK_RECIPE_SCHEMA_VERSION;
const operationNames: readonly BulkTransformOperation[] = ['multiply', 'add', 'set', 'round', 'min', 'max', 'clamp'];
const roundingNames = ['none', 'round', 'floor', 'ceil'] as const;
const MAX_TAGS = 8;
const TAG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export interface BulkTransformRecipeMetadata {
  name?: string;
  description?: string;
  tags?: string[];
  gameVersion?: string;
}

export interface BulkTransformRecipe
  extends Pick<BulkTransformRule, 'pathPrefix' | 'maxFiles'>,
    BulkTransformRecipeMetadata {
  operations: BulkTransformOperationRule[];
}

export interface BuiltInBulkRecipe extends BulkTransformRecipe {
  id: string;
  name: string;
  description: string;
  gameVersion: string;
  tags: string[];
}

export const BUILT_IN_BULK_RECIPES: readonly BuiltInBulkRecipe[] = [
  {
    id: 'xl-capital-hull-boost',
    name: 'XL Capital Hull +50%',
    description: 'Scales maximum hull by 1.5x (rounded to nearest 1,000) across XL ship macros.',
    gameVersion: '9.00',
    tags: ['ships', 'hull', 'capital'],
    pathPrefix: 'assets/units/size_xl/macros',
    maxFiles: 250,
    operations: [
      {
        id: 'xl-hull-max',
        selector: '/macros/macro/properties/hull/@max',
        operation: 'multiply',
        operand: 1.5,
        rounding: 'round',
        roundingIncrement: 1000,
      },
    ],
  },
  {
    id: 'shield-capacity-and-recharge',
    name: 'Shield Capacity +25% & Recharge +15%',
    description: 'Boosts shield generator maximum capacity (+25%) and recharge rate (+15%) atomically.',
    gameVersion: '9.00',
    tags: ['shields', 'combat'],
    pathPrefix: 'assets/props/surfaceelements/macros',
    maxFiles: 300,
    operations: [
      {
        id: 'shield-max',
        selector: "/macros/macro[@class='shieldgenerator']/properties/recharge/@max",
        operation: 'multiply',
        operand: 1.25,
        rounding: 'round',
        roundingIncrement: 100,
      },
      {
        id: 'shield-rate',
        selector: "/macros/macro[@class='shieldgenerator']/properties/recharge/@rate",
        operation: 'multiply',
        operand: 1.15,
        rounding: 'round',
        roundingIncrement: 1,
      },
    ],
  },
  {
    id: 'projectile-speed-boost',
    name: 'Projectile Speed +20%',
    description: 'Increases bullet projectile speed by 20% across weaponfx bullet macros.',
    gameVersion: '9.00',
    tags: ['weapons', 'projectiles'],
    pathPrefix: 'assets/fx/weaponfx/macros',
    maxFiles: 450,
    operations: [
      {
        id: 'bullet-speed',
        selector: "/macros/macro[@class='bullet']/properties/bullet/@speed",
        operation: 'multiply',
        operand: 1.2,
        rounding: 'round',
        roundingIncrement: 1,
      },
    ],
  },
  {
    id: 'engine-forward-thrust-boost',
    name: 'Engine Forward Thrust +20%',
    description: 'Increases forward thrust by 20% (rounded to nearest 10) across ship engine macros.',
    gameVersion: '9.00',
    tags: ['engines', 'flight'],
    pathPrefix: 'assets/props/engines/macros',
    maxFiles: 450,
    operations: [
      {
        id: 'forward-thrust',
        selector: "/macros/macro[@class='engine']/properties/thrust/@forward",
        operation: 'multiply',
        operand: 1.2,
        rounding: 'round',
        roundingIncrement: 10,
      },
    ],
  },
];

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a recipe object.');
  return value as Record<string, unknown>;
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function hasControlChars(text: string, allowNewlines: boolean): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (allowNewlines && (code === 10 || code === 13)) continue;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function readOptionalText(value: unknown, field: string, maxLength: number, allowNewlines = false): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`Recipe ${field} must be a string.`);
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > maxLength || hasControlChars(trimmed, allowNewlines)) {
    throw new Error(`Recipe ${field} must be ${maxLength} characters or fewer without control characters.`);
  }
  return trimmed;
}

function readOptionalTags(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error('Recipe tags must be an array of lowercase tags.');
  if (value.length === 0) return undefined;
  if (value.length > MAX_TAGS) throw new Error(`Recipe tags can contain at most ${MAX_TAGS} entries.`);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') throw new Error('Recipe tags must be lowercase strings.');
    const normalized = entry.trim().toLowerCase();
    if (!TAG_PATTERN.test(normalized)) {
      throw new Error('Recipe tags must match ^[a-z0-9][a-z0-9_-]{0,31}$.');
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out.length ? out : undefined;
}

function isRelativeCorpusScope(pathPrefix: string): boolean {
  const normalized = pathPrefix.trim().replace(/\\/g, '/');
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return false;
  const segments = normalized.split('/');
  return !segments.includes('..') && !segments.includes('.');
}

function readOperation(value: unknown, index: number): BulkTransformOperationRule {
  const { id, selector, operation, operand, rounding, roundingIncrement } = object(value);
  const name = operationNames.find(candidate => candidate === operation);
  const roundingMode = roundingNames.find(candidate => candidate === rounding);
  const label = `Field ${index + 1}`;
  if (typeof id !== 'string' || !id.trim() || id !== id.trim() || id.length > 128) throw new Error(`${label} needs a stable operation ID.`);
  if (typeof selector !== 'string' || !selector.trim() || selector.length > 16_384) throw new Error(`${label} needs a selector of up to 16,384 characters.`);
  if (!name || !roundingMode || !finiteNumber(roundingIncrement) || roundingIncrement <= 0) {
    throw new Error(`${label} has an unsupported operation or rounding setting.`);
  }

  if (name === 'clamp') {
    if (!Array.isArray(operand) || operand.length !== 2 || !finiteNumber(operand[0]) || !finiteNumber(operand[1]) || operand[0] > operand[1]) {
      throw new Error(`${label} needs a finite minimum and maximum in ascending order.`);
    }
    return { id, selector, operation: name, operand: [operand[0], operand[1]], rounding: roundingMode, roundingIncrement };
  }
  if (!finiteNumber(operand)) throw new Error(`${label} needs a finite numeric operand.`);
  return { id, selector, operation: name, operand, rounding: roundingMode, roundingIncrement };
}

function readInputs(value: Record<string, unknown>): BulkTransformRecipe {
  const { pathPrefix, maxFiles, operations, name, description, tags, gameVersion } = value;
  if (typeof pathPrefix !== 'string' || !pathPrefix.trim() || pathPrefix.length > 4_096) throw new Error('Choose a corpus path scope.');
  if (!isRelativeCorpusScope(pathPrefix)) throw new Error('Corpus path scope must be a relative X4 path without traversal.');
  if (typeof maxFiles !== 'number' || !Number.isInteger(maxFiles) || maxFiles < 1 || maxFiles > 500) throw new Error('The safety cap must be an integer from 1 to 500.');
  if (!Array.isArray(operations) || operations.length < 1 || operations.length > BULK_RECIPE_MAX_OPERATIONS) {
    throw new Error(`A recipe needs 1 to ${BULK_RECIPE_MAX_OPERATIONS} numeric operations.`);
  }
  const parsed = operations.map(readOperation);
  if (new Set(parsed.map(operation => operation.id)).size !== parsed.length) throw new Error('A recipe needs a unique ID for each operation.');

  const cleanName = readOptionalText(name, 'name', 120, false);
  const cleanDescription = readOptionalText(description, 'description', 1000, true);
  const cleanTags = readOptionalTags(tags);
  const cleanGameVersion = readOptionalText(gameVersion, 'gameVersion', 32, false);

  return {
    ...(cleanName !== undefined ? { name: cleanName } : {}),
    ...(cleanDescription !== undefined ? { description: cleanDescription } : {}),
    ...(cleanTags !== undefined ? { tags: cleanTags } : {}),
    ...(cleanGameVersion !== undefined ? { gameVersion: cleanGameVersion } : {}),
    pathPrefix: pathPrefix.trim(),
    maxFiles,
    operations: parsed,
  };
}

function slugifySegment(value: string, fallback: string): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
  return slug || fallback;
}

export function suggestBulkRecipeFilename(name?: string): string {
  if (!name || !name.trim()) return 'x4-bulk-transform.recipe.json';
  return `${slugifySegment(name, 'x4-bulk-transform')}.recipe.json`;
}

export function recipeOwnershipId(recipe: Pick<BulkTransformRecipe, 'name' | 'pathPrefix' | 'operations'>): string {
  const trimmedName = recipe.name?.trim();
  const base = trimmedName
    ? slugifySegment(trimmedName, 'recipe')
    : `scope-${slugifySegment(recipe.pathPrefix, 'corpus')}`;
  const identityInput = trimmedName
    ? `name:${trimmedName.toLowerCase()}`
    : `scope:${recipe.pathPrefix.trim().toLowerCase()}:${recipe.operations.map(op => op.id).join(',')}`;
  return `${base}-${fnvHash(identityInput).slice(0, 8)}`;
}

export function writeBulkTransformRecipe(inputs: BulkTransformRecipe): string {
  const clean = readInputs({ ...inputs });
  const payload: Record<string, unknown> = { schemaVersion };
  if (clean.name !== undefined) payload.name = clean.name;
  if (clean.description !== undefined) payload.description = clean.description;
  if (clean.tags !== undefined) payload.tags = clean.tags;
  if (clean.gameVersion !== undefined) payload.gameVersion = clean.gameVersion;
  payload.pathPrefix = clean.pathPrefix;
  payload.maxFiles = clean.maxFiles;
  payload.operations = clean.operations;
  return `${JSON.stringify(payload, null, 2)}\n`;
}

export function readBulkTransformRecipe(text: string): BulkTransformRecipe {
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { throw new Error('This recipe file is not valid JSON.'); }
  const data = object(value);
  if (data.schemaVersion !== schemaVersion) throw new Error('This bulk transform recipe version is unsupported.');
  return readInputs(data);
}

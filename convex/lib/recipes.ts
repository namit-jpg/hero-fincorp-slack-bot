// Turns an outcome "recipe" (object + field templates) into a concrete
// Salesforce record body. Recipes live in configuration (HFC_OUTCOME_RECIPES)
// so the client's object and field API names can be mapped on the install
// call without a code change.
//
//   "{amount}"            -> 4500        (a lone placeholder keeps its type)
//   "Paid {amountDisplay}" -> "Paid ₹4,500"
//   a field that renders empty is omitted, so optional links (WhatId,
//   OwnerId) simply drop out when the value is not known.

import type { SfWriteRecipe } from "./config";

export type RecipeContext = Record<string, string | number | boolean | undefined | null>;

const LONE = /^\{([a-zA-Z0-9_]+)\}$/;
const ANY = /\{([a-zA-Z0-9_]+)\}/g;

export function renderValue(template: string, ctx: RecipeContext): unknown {
  const lone = LONE.exec(template);
  if (lone) {
    const v = ctx[lone[1]];
    return v === undefined || v === null || v === "" ? undefined : v;
  }
  let missingAll = true;
  const out = template.replace(ANY, (_, key: string) => {
    const v = ctx[key];
    if (v === undefined || v === null || v === "") return "";
    missingAll = false;
    return String(v);
  });
  const hasPlaceholders = ANY.test(template);
  ANY.lastIndex = 0;
  if (hasPlaceholders && missingAll && out.trim() === "") return undefined;
  return out;
}

export function renderRecipe(recipe: SfWriteRecipe, ctx: RecipeContext): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const [field, template] of Object.entries(recipe.fields)) {
    const v = typeof template === "string" ? renderValue(template, ctx) : template;
    if (v !== undefined) body[field] = typeof v === "string" ? truncateForField(field, v) : v;
  }
  return body;
}

// Standard-field limits that commonly bite (Task.Subject is 255).
function truncateForField(field: string, value: string): string {
  if (field === "Subject" && value.length > 255) return value.slice(0, 252) + "...";
  if (value.length > 32000) return value.slice(0, 31997) + "...";
  return value;
}

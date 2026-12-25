/**
 * Settings · default model seeding. When no model is saved, the form may pre-fill the framework's
 * own default for the provider, but only when that id is in the provider's list. It never falls
 * back to the first listed model: list order is the provider's, not a recommendation (a local
 * provider can list a 36 GB model first on a 16 GB GPU). With no framework default the form shows
 * "Choose a model" and saves none.
 */
export function seedDefaultModel(frameworkDefault: string | undefined, options: readonly { readonly value: string }[]): string {
  return frameworkDefault !== undefined && options.some((o) => o.value === frameworkDefault) ? frameworkDefault : "";
}

/** Placeholder the model picker shows while no model is chosen. */
export const CHOOSE_MODEL_LABEL = "Choose a model";

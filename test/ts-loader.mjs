import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

export async function resolve(specifier, context, nextResolve) {
  if (
    (specifier.startsWith("./") || specifier.startsWith("../")) &&
    specifier.endsWith(".js") &&
    context.parentURL
  ) {
    const tsSpecifier = specifier.slice(0, -3) + ".ts";
    const resolvedJsUrl = new URL(specifier, context.parentURL);
    const resolvedTsUrl = new URL(tsSpecifier, context.parentURL);

    if (!existsSync(fileURLToPath(resolvedJsUrl)) && existsSync(fileURLToPath(resolvedTsUrl))) {
      return nextResolve(tsSpecifier, context);
    }
  }
  return nextResolve(specifier, context);
}

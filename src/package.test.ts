import { globSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, relative, resolve, sep, win32 } from "node:path";

import { parse, parseExpression } from "@babel/parser";
import { type Node, traverseFast } from "@babel/types";
import { expect, it } from "vitest";

import manifest from "../package.json";

const root = resolve(import.meta.dirname, "..");

it("keeps paths in package TypeScript configs inside the package", () => {
  const violations: string[] = [];
  for (const file of globSync("**/tsconfig*.json", { cwd: root, exclude: ["node_modules/**", "dist/**"] })) {
    // TypeScript accepts comments and trailing commas in its configs.
    traverseFast(parseExpression(readFileSync(resolve(root, file), "utf8")), (node) => {
      if (node.type !== "StringLiteral") return;
      const path = node.value.replaceAll("\\", "/");
      const target = relative(root, resolve(root, dirname(file), path));
      if (win32.isAbsolute(path) || target === ".." || target.startsWith(".." + sep))
        violations.push(file + " references " + path);
    });
  }
  expect(violations).toEqual([]);
});

it("ships without runtime dependencies beyond its Electron peer", () => {
  const { dependencies, optionalDependencies } = { dependencies: {}, optionalDependencies: {}, ...manifest };
  expect(dependencies).toEqual({});
  expect(optionalDependencies).toEqual({});
  expect(Object.keys(manifest.peerDependencies)).toEqual(["electron"]);
});

function moduleReference(node: Node): Node | undefined | null {
  switch (node.type) {
    case "ImportDeclaration":
    case "ExportNamedDeclaration":
    case "ExportAllDeclaration":
    case "ImportExpression":
      return node.source;
    case "TSImportType":
      return node.argument;
    case "TSExternalModuleReference":
      return node.expression;
    case "CallExpression":
      if (node.callee.type === "Identifier" && node.callee.name === "require") return node.arguments[0];
  }
  return undefined;
}

it("resolves literal module references within the package or its declared dependencies", () => {
  const developmentPackages = new Set(Object.keys(manifest.devDependencies));
  const violations: string[] = [];
  for (const file of globSync("**/*.{ts,tsx,js,mts,cts,mjs,cjs}", {
    cwd: root,
    exclude: ["node_modules/**", "dist/**"],
  })) {
    const sourcePath = file.split(sep).join("/");
    const production =
      sourcePath.startsWith("src/") && !sourcePath.endsWith(".test.ts") && !sourcePath.startsWith("src/testing/");
    const source = readFileSync(resolve(root, file), "utf8");
    const tree = parse(source, {
      sourceType: "unambiguous",
      plugins: ["typescript", "jsx"],
      createImportExpressions: true,
    });
    traverseFast(tree, (node) => {
      const ref = moduleReference(node);
      const specifier =
        ref?.type === "StringLiteral"
          ? ref.value
          : ref?.type === "TemplateLiteral" && ref.expressions.length === 0
            ? ref.quasis[0].value.cooked
            : undefined;
      if (!specifier) return;
      if (specifier.startsWith(".")) {
        const target = relative(root, resolve(root, dirname(file), specifier));
        if (target !== ".." && !target.startsWith(".." + sep)) return;
      } else {
        const name = specifier
          .split("/")
          .slice(0, specifier.startsWith("@") ? 2 : 1)
          .join("/");
        if (isBuiltin(specifier) || name === "electron" || (!production && developmentPackages.has(name))) return;
      }
      violations.push(file + " imports " + specifier);
    });
  }
  expect(violations).toEqual([]);
});

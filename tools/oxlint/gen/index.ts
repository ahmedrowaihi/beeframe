import { defineRule, eslintCompatPlugin } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";
import * as Gen from "../../../src/runtime/gen/Gen.ts";

// A JS plugin sees no types, so a Gen is recognised by syntax: a `function*` declared in the file, a method declared
// `*name()` in it, a generator function `beeframe/gen/Gen` exports, or a Clock, Semaphore, Memo or TestClock method.

const GEN_MODULE = /(?:^|\/)gen\/Gen(?:\.ts)?$|^\.\.?\/Gen\.ts$/u;
const GEN_FUNCTIONS = new Set(
  Object.entries(Gen).flatMap(([name, value]) => (value.constructor.name === "GeneratorFunction" ? [name] : [])),
);
const GEN_METHODS = new Set(["sleep", "withPermit", "tryWithPermit", "get", "adjust", "setTime"]);

type FunctionNode = ESTree.Function | ESTree.ArrowFunctionExpression;

function enclosingFunction(node: ESTree.Node): FunctionNode | undefined {
  let current = node.parent;
  while (current !== null && current !== undefined) {
    if (current.type === "FunctionDeclaration" || current.type === "FunctionExpression" || current.type === "ArrowFunctionExpression") {
      return current;
    }
    current = current.parent;
  }
  return undefined;
}

function returnsGen(node: FunctionNode): boolean {
  const annotation = node.returnType?.typeAnnotation;
  if (annotation?.type !== "TSTypeReference") return false;
  const name = annotation.typeName;
  if (name.type === "Identifier") return name.name === "Gen";
  return name.type === "TSQualifiedName" && name.right.name === "Gen";
}

function importsGen(program: ESTree.Program): boolean {
  return program.body.some(
    (statement) =>
      statement.type === "ImportDeclaration" &&
      statement.importKind !== "type" &&
      GEN_MODULE.test(statement.source.value) &&
      statement.specifiers.some((specifier) => specifier.type !== "ImportSpecifier" || specifier.importKind !== "type")
  );
}

const noBareYieldRule = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Disallow a bare `yield` in a Gen: only `yield*` runs a step." },
    messages: {
      bareYield:
        "A bare `yield` in a Gen hands its value to the driver as a failure. Write `yield*` to run the Gen or error it names.",
    },
  },
  create(context) {
    let genFile = false;
    return {
      Program(node) {
        genFile = importsGen(node);
      },
      YieldExpression(node) {
        if (node.delegate) return;
        const owner = enclosingFunction(node);
        if (owner !== undefined && (genFile || returnsGen(owner))) context.report({ node, messageId: "bareYield" });
      },
    };
  },
});

function calleeName(callee: ESTree.Expression): { readonly name: string; readonly method: boolean } | undefined {
  if (callee.type === "Identifier") return { name: callee.name, method: false };
  if (callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier") {
    return { name: callee.property.name, method: true };
  }
  return undefined;
}

const noFloatingGenRule = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Disallow calling a Gen and dropping it: a Gen does nothing until it is run or `yield*`ed." },
    messages: {
      floating: "`{{name}}(…)` makes a Gen and drops it, so it never runs. `yield*` it, return it or pass it on.",
    },
  },
  create(context) {
    const functions = new Set<string>();
    const methods = new Set(GEN_METHODS);
    const statements: Array<ESTree.ExpressionStatement> = [];
    return {
      ImportDeclaration(node) {
        if (!GEN_MODULE.test(node.source.value)) return;
        for (const specifier of node.specifiers) {
          if (specifier.type !== "ImportSpecifier" || specifier.imported.type !== "Identifier") continue;
          if (GEN_FUNCTIONS.has(specifier.imported.name)) functions.add(specifier.local.name);
        }
      },
      FunctionDeclaration(node) {
        if (node.generator && node.id !== null) functions.add(node.id.name);
      },
      VariableDeclarator(node) {
        if (node.id.type === "Identifier" && node.init?.type === "FunctionExpression" && node.init.generator) functions.add(node.id.name);
      },
      MethodDefinition(node) {
        if (node.value.generator && node.key.type === "Identifier") methods.add(node.key.name);
      },
      Property(node) {
        if (node.value.type === "FunctionExpression" && node.value.generator && node.key.type === "Identifier") methods.add(node.key.name);
      },
      ExpressionStatement(node) {
        statements.push(node);
      },
      "Program:exit"() {
        for (const statement of statements) {
          if (statement.expression.type !== "CallExpression") continue;
          const callee = calleeName(statement.expression.callee);
          if (callee === undefined || !(callee.method ? methods : functions).has(callee.name)) continue;
          context.report({ node: statement, messageId: "floating", data: { name: callee.name } });
        }
      },
    };
  },
});

/** Rules for code written on beeframe/gen. */
const genPlugin = eslintCompatPlugin({
  meta: { name: "gen" },
  rules: {
    "no-bare-yield": noBareYieldRule,
    "no-floating-gen": noFloatingGenRule,
  },
});

export default genPlugin;

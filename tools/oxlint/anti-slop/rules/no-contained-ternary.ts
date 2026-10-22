import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

/**
 * `no-nested-ternary` only sees a conditional that is the direct test, consequent or alternate of
 * another. One wrapped in parentheses, a template literal, a call argument or either side of a binary
 * operator reads exactly as nested but passes, so this looks at containment rather than position.
 *
 * A conditional inside a *function* within another's branch is not contained: the branch chooses the
 * function, and the inner conditional runs on its own arguments.
 */
function containingConditional(node: ESTree.Node): ESTree.Node | undefined {
  let current = node.parent;
  while (current !== null && current !== undefined) {
    if (
      current.type === "FunctionExpression" ||
      current.type === "ArrowFunctionExpression" ||
      current.type === "FunctionDeclaration" ||
      current.type === "ClassBody"
    ) {
      return undefined;
    }
    if (current.type === "ConditionalExpression") return current;
    current = current.parent;
  }
  return undefined;
}

export const noContainedTernaryRule = defineRule({
  meta: {
    type: "suggestion",
    docs: { description: "Disallow a conditional expression contained anywhere inside another one." },
    messages: {
      avoid:
        "This conditional reads as nested inside another one, whatever stands between them. Lift it into an `if`, a named helper or a `const` above.",
    },
  },
  createOnce(context) {
    return {
      ConditionalExpression(node) {
        if (containingConditional(node) !== undefined) {
          context.report({ node, messageId: "avoid" });
        }
      },
    };
  },
});

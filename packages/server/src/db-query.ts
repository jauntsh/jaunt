import type { StoredManifest } from "@jauntsh/shared";

export type Value = string | number | boolean | null;
export const forUpdate = Symbol("row lock");
type Argument = Value | typeof forUpdate | string[] | { manifest: StoredManifest };
export type Query = <Row = Record<string, unknown>>(sql: TemplateStringsArray, ...args: Argument[]) => Promise<Row[]>;

export function query(
  dialect: "postgres" | "sqlite",
  execute: <Row>(text: string, values: Value[]) => Promise<Row[]>,
): Query {
  const postgres = dialect === "postgres";
  return <Row>(sql: TemplateStringsArray, ...args: Argument[]) => {
    const values: Value[] = [];
    function bind(value: Value) {
      values.push(value);
      return postgres ? "$" + values.length : "?";
    }
    let text = sql[0];
    for (const [index, arg] of args.entries()) {
      if (arg === forUpdate) {
        if (postgres) text += " FOR UPDATE";
      } else if (Array.isArray(arg)) {
        const parameter = bind(JSON.stringify(arg));
        text += postgres ? "jsonb_array_elements_text(" + parameter + "::text::jsonb) AS hashes(value)" : "json_each(" + parameter + ")";
      } else if (arg !== null && typeof arg === "object") {
        const parameter = bind(JSON.stringify(arg.manifest));
        text += postgres ? parameter + "::text::jsonb" : parameter;
      } else {
        text += bind(arg);
      }
      text += sql[index + 1];
    }
    return execute<Row>(text, values);
  };
}

export interface Connection {
  query: Query;
  transaction<T>(job: (sql: Query) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

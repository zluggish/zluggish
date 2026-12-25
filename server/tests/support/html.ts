import assert from 'node:assert/strict';
import { Schema } from 'effect';

const link = Schema.optional(Schema.Struct({ href: Schema.String, label: Schema.String }));

const launcherModel = Schema.Struct({
  kind: Schema.String,
  title: Schema.String,
  csrf: Schema.String,
  webApp: Schema.optional(Schema.NullOr(Schema.String)),
  message: Schema.optional(Schema.String),
  accessEmail: Schema.optional(Schema.NullOr(Schema.String)),
  retry: link,
  signIn: link,
  forms: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      fields: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.optional(Schema.Unknown) })),
      user: Schema.optional(
        Schema.Struct({
          workout: Schema.optional(Schema.NullOr(Schema.Struct({ name: Schema.String, minutes: Schema.Finite }))),
        }),
      ),
    }),
  ),
});

export function launcherProps(html: string) {
  const json = /<script type="application\/json" id="launcher-props">(.*?)<\/script>/s.exec(html)?.[1];
  assert.ok(json, 'the page embeds its model');

  return Schema.decodeUnknownSync(launcherModel)(JSON.parse(json));
}

export const riderIds = (props: typeof launcherModel.Type) =>
  props.forms.flatMap((form) =>
    form.fields.filter((field) => field.name === 'player_id').map((field) => Number(field.value)),
  );

export function inputValue(html: string, name: string) {
  for (const input of html.matchAll(/<input\b[^>]*>/gi)) {
    const attributes = new Map(
      Array.from(input[0].matchAll(/([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g), (match) => [
        match[1],
        match[2] ?? match[3] ?? match[4],
      ]),
    );

    if (attributes.get('name') === name) {
      return attributes.get('value');
    }
  }

  return;
}

export async function responseStatus(response: Promise<Response> | Response) {
  const result = await Promise.resolve(response);

  return result.status;
}

export async function responseJson(response: Promise<Response> | Response): Promise<any> {
  const result = await response;

  return result.json();
}

export async function responseText(response: Promise<Response> | Response) {
  const result = await response;

  return result.text();
}

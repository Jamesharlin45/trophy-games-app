import nextConfig from "eslint-config-next";

const baseConfig = Array.isArray(nextConfig) ? [...nextConfig] : [nextConfig];

const supabaseFilterMethods =
    "^(eq|neq|lt|lte|gt|gte|in|is|or|filter|match|not)$";

const eslintConfig = [
    { ignores: ["debug_bf_us.js", "debug_bf_us1.js", "debug_*.js"] },
    ...baseConfig,
    {
        rules: {
            // PostgREST serialises a Date with Date.toString(), which Postgres
            // rejects on timestamptz columns. Dates must go through toIso()/
            // nowIso() from lib/db/dates before reaching any Supabase filter.
            "no-restricted-syntax": [
                "error",
                {
                    selector: `CallExpression[callee.property.name=/${supabaseFilterMethods}/] > NewExpression[callee.name='Date']`,
                    message: "Use toIso()/nowIso() from lib/db/dates instead of new Date() in a Supabase filter.",
                },
                {
                    selector: `CallExpression[callee.property.name=/${supabaseFilterMethods}/] > CallExpression[callee.object.name='Date'][callee.property.name='now']`,
                    message: "Use toIso()/nowIso() from lib/db/dates instead of Date.now() in a Supabase filter.",
                },
            ],
        },
    },
];

export default eslintConfig;

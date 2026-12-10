/**
 * THE SHIPPED SERVER TEMPLATES - intentionally empty.
 *
 * The owner has not yet supplied the Country, Political Party or Military Unit templates, and nothing may be invented in their place (no roles, categories,
 * channels, colours, hierarchy or permissions). Until a definition is added here, the dashboard shows that kind as "not configured" and cannot execute it.
 *
 * To add one later, put the raw definition under its kind (see `TemplateDefinition` in templates.ts and docs/SERVER_TEMPLATES.md). It is validated when the
 * bot starts: an invalid definition shows as "invalid" with its problems, a `status: 'draft'` one can be previewed but not run, a `status: 'ready'` one can be run.
 * Nothing else in the engine, the dashboard or the database changes.
 */
import { templateSourceFrom, type TemplateKind, type TemplateSource } from './templates.js';

export const TEMPLATE_DEFINITIONS: Partial<Record<TemplateKind, unknown>> = {};

export const shippedTemplates: TemplateSource = templateSourceFrom(TEMPLATE_DEFINITIONS);

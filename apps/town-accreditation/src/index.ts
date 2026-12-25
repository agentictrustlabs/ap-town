// town-accreditation: the town's accreditation resolver (spec 465 §6.2.2). An estate in the town's account binds this
// Worker as a service (`MEMBERSHIP_ACCREDITATION`) and calls `resolve(question)`; anyone else uses the HTTP routes.
import { WorkerEntrypoint } from 'cloudflare:workers';
import { AccreditationDecisions, type Env } from './decisions-do.js';
import { questionId, type AccreditationAnswer, type AccreditationQuestion } from './question.js';
import { createService } from './service.js';
import { parseSettings, type Settings } from './settings.js';

export { AccreditationDecisions };

let parsed: { from: Env; settings: Settings } | undefined;
function service(env: Env) {
  return createService({
    settings: () => (parsed?.from === env ? parsed : (parsed = { from: env, settings: parseSettings(env) })).settings,
    now: () => Date.now(),
    async decide(question: AccreditationQuestion): Promise<AccreditationAnswer> {
      const stub = env.DECISIONS.get(env.DECISIONS.idFromName('question-v1:' + (await questionId(question))));
      const response = await stub.fetch('https://decisions.internal/resolve', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(question) });
      if (!response.ok) throw new Error('the decision could not be read');
      return (await response.json()) as AccreditationAnswer;
    },
  });
}

export default class TownAccreditation extends WorkerEntrypoint<Env> {
  /** The service-binding door: `env.MEMBERSHIP_ACCREDITATION.resolve(question)`. */
  async resolve(question: AccreditationQuestion): Promise<AccreditationAnswer> {
    return service(this.env).resolve(question);
  }
  override async fetch(request: Request): Promise<Response> {
    return service(this.env).fetch(request);
  }
}

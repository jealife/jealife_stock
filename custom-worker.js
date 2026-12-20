// Point d'entrée du Worker : celui généré par OpenNext, plus les tâches
// planifiées qui remplacent les crons Vercel (wrangler.jsonc > triggers).
// @ts-ignore `.open-next/worker.js` n'existe qu'après la construction.
import { default as handler } from "./.open-next/worker.js";

const CRON_ROUTES = {
    "0 3 * * *": "/api/cron/sync-counters",
    "20 3 * * *": "/api/cron/backup-database",
};

export default {
    fetch: handler.fetch,

    async scheduled(event, env, ctx) {
        const path = CRON_ROUTES[event.cron];
        if (!path) return;
        const request = new Request(`https://stock.jealife.com${path}`, {
            headers: { Authorization: `Bearer ${env.CRON_SECRET}` },
        });
        const response = await handler.fetch(request, env, ctx);
        console.log(`[cron] ${path} : ${response.status}`);
    },
};

// @ts-ignore
export { DOQueueHandler } from "./.open-next/worker.js";

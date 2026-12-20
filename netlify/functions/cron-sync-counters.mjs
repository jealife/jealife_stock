// Remplace le cron Vercel (vercel.json) : recalcule les compteurs chaque
// nuit à 3 h UTC en appelant la route protégée par CRON_SECRET.
export default async () => {
    const res = await fetch(`${process.env.URL}/api/cron/sync-counters`, {
        headers: { Authorization: `Bearer ${process.env.CRON_SECRET}` },
    });
    console.log("sync-counters", res.status);
};

export const config = { schedule: "0 3 * * *" };

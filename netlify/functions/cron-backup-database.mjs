// Remplace le cron Vercel (vercel.json) : sauvegarde de la base chaque nuit
// à 3 h 20 UTC. Une fonction planifiée Netlify s'arrête au bout de 30 s :
// si la sauvegarde dure plus longtemps, passer en fonction d'arrière-plan.
export default async () => {
    const res = await fetch(`${process.env.URL}/api/cron/backup-database`, {
        headers: { Authorization: `Bearer ${process.env.CRON_SECRET}` },
    });
    console.log("backup-database", res.status);
};

export const config = { schedule: "20 3 * * *" };

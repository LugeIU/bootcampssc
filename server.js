const express = require('express');
const cron = require('node-cron');
require('dotenv').config();

const { initDB } = require('./database');
const { getPuuidByRiotId, getRiotIdByPuuid, getTftRankByPuuid, getRecent20Stats } = require('./riotService');

const app = express();
app.use(express.json());
app.use(express.static('public')) ;

let db;
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// Tự động nâng cấp bảng cũ để lưu thêm Tên thật, Top 4%, Top 1%, Biến thiên điểm 20 trận
async function migrateDatabase() {
    const columns = await db.all("PRAGMA table_info(players)");
    const colNames = columns.map(c => c.name);

    const addColumn = async (name, typeDef) => {
        if (!colNames.includes(name)) {
            await db.exec(`ALTER TABLE players ADD COLUMN ${name} ${typeDef}`);
        }
    };

    await addColumn('real_name', "TEXT DEFAULT ''");
    await addColumn('top4_rate', 'REAL DEFAULT 0');
    await addColumn('top1_rate', 'REAL DEFAULT 0');
    await addColumn('lp_change_20', 'INTEGER DEFAULT 0');
    await addColumn('baseline_points', 'INTEGER DEFAULT 0');
}

async function updateAllPlayers() {
    console.log(`[${new Date().toLocaleTimeString()}] Đang đồng bộ dữ liệu SSC Leaderboard...`);
    const players = await db.all("SELECT * FROM players");

    for (const player of players) {
        try {
            const latestRiotId = await getRiotIdByPuuid(player.puuid);
            const stats = await getTftRankByPuuid(player.puuid);
            const recent = await getRecent20Stats(player.puuid);

            // Lưu mốc điểm ban đầu (nếu chưa có) để tính biến thiên LP
            const baseline = player.baseline_points && player.baseline_points > 0
                ? player.baseline_points
                : stats.total_points;

            const lpDelta = stats.total_points - baseline;

            await db.run(
                `UPDATE players 
                 SET riot_id = ?, current_rank = ?, current_lp = ?, total_points = ?, 
                     games_played = ?, top4_rate = ?, top1_rate = ?, 
                     baseline_points = ?, lp_change_20 = ?, last_updated = CURRENT_TIMESTAMP 
                 WHERE id = ?`,
                [
                    latestRiotId,
                    stats.current_rank,
                    stats.current_lp,
                    stats.total_points,
                    stats.games_played,
                    recent.top4_rate,
                    recent.top1_rate,
                    baseline,
                    lpDelta,
                    player.id
                ]
            );
        } catch (err) {
            console.error(`Lỗi cập nhật ${player.riot_id}:`, err.response?.status || err.message);
        }
        await sleep(500);
    }
}

// 1. Lấy danh sách toàn bộ thành viên / BXH
app.get('/api/players', async (req, res) => {
    const players = await db.all("SELECT * FROM players ORDER BY total_points DESC");
    res.json({ players });
});

// 2. Xác thực Admin
app.post('/api/admin/login', (req, res) => {
    if (req.body.secret === process.env.ADMIN_SECRET) {
        res.json({ success: true });
    } else {
        res.status(403).json({ error: 'Mật khẩu Admin không chính xác!' });
    }
});

// 3. Admin thêm thành viên mới (tên thật + Riot ID)
app.post('/api/admin/add-member', async (req, res) => {
    const { secret, real_name, riot_id } = req.body;
    if (secret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Không có quyền truy cập' });
    if (!riot_id) return res.status(400).json({ error: 'Vui lòng nhập Riot ID!' });

    try {
        const { puuid, formattedName } = await getPuuidByRiotId(riot_id);
        const existing = await db.get("SELECT * FROM players WHERE puuid = ?", [puuid]);
        if (existing) return res.status(400).json({ error: `Tài khoản ${formattedName} đã có trong danh sách SSC!` });

        const stats = await getTftRankByPuuid(puuid);
        const recent = await getRecent20Stats(puuid);

        await db.run(
            `INSERT INTO players (real_name, riot_id, puuid, preferred_tier, tier_group, status, current_rank, current_lp, total_points, games_played, top4_rate, top1_rate, baseline_points, lp_change_20)
             VALUES (?, ?, ?, 1, 1, 'ACTIVE', ?, ?, ?, ?, ?, ?, ?, 0)`,
            [
                (real_name || '').trim(),
                formattedName,
                puuid,
                stats.current_rank,
                stats.current_lp,
                stats.total_points,
                stats.games_played,
                recent.top4_rate,
                recent.top1_rate,
                stats.total_points
            ]
        );

        res.json({ message: `Đã thêm thành viên ${real_name ? real_name + ' - ' : ''}${formattedName}!` });
    } catch (err) {
        res.status(400).json({ error: 'Không tìm thấy Riot ID này hoặc sai định dạng (VD: TenBan#VN2)' });
    }
});

// 4. Admin cập nhật Tên thật cho thành viên đã có
app.post('/api/admin/edit-member', async (req, res) => {
    const { secret, id, real_name } = req.body;
    if (secret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Không có quyền truy cập' });

    await db.run("UPDATE players SET real_name = ? WHERE id = ?", [(real_name || '').trim(), id]);
    res.json({ message: 'Đã lưu tên thật thành công!' });
});

// 5. Xóa thành viên
app.delete('/api/admin/delete-player/:id', async (req, res) => {
    if (req.body.secret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Không có quyền truy cập' });
    await db.run("DELETE FROM players WHERE id = ?", [req.params.id]);
    res.json({ message: 'Đã xóa thành viên.' });
});

// 6. Đặt lại mốc tính biến thiên LP
app.post('/api/admin/reset-lp-baseline', async (req, res) => {
    if (req.body.secret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Không có quyền truy cập' });
    await db.run("UPDATE players SET baseline_points = total_points, lp_change_20 = 0");
    res.json({ message: 'Đã đặt lại mốc biến thiên điểm về 0 LP cho toàn bộ thành viên!' });
});

// 7. Ép cập nhật dữ liệu Riot ngay
app.post('/api/admin/force-update', async (req, res) => {
    if (req.body.secret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Không có quyền truy cập' });
    await updateAllPlayers();
    res.json({ message: 'Đã cập nhật xong BXH, tỉ lệ Top 4 / Top 1 từ Riot!' });
});

// Tự động cập nhật mỗi 20 phút
cron.schedule('*/20 * * * *', () => {
    updateAllPlayers();
});

initDB().then(async (database) => {
    db = database;
    await migrateDatabase();
    const PORT = process.env.PORT || 3000;
    app.listen(PORT, () => console.log(`SSC Hub Server đang chạy tại: http://localhost:${PORT}`));
});

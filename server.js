const express = require('express');
const cron = require('node-cron');
require('dotenv').config();

const { initDB } = require('./database');
const { getPuuidByRiotId, getRiotIdByPuuid, getTftRankByPuuid, getGamesCountSince } = require('./riotService');

const app = express();
app.use(express.json());
app.use(express.static('public'));

let db;
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const REGISTRATION_DEADLINE = new Date('2026-12-01T23:59:59+07:00');
// Mốc bắt đầu tính trận: 05:00 sáng ngày 02/12/2026 (Giờ Việt Nam)
const TOURNAMENT_START = new Date('2026-12-02T05:00:00+07:00');
const DEFAULT_START_EPOCH = Math.floor(TOURNAMENT_START.getTime() / 1000);

async function autoFallbackTiersIfNeeded() {
    if (new Date() >= TOURNAMENT_START) {
        const pending = await db.all("SELECT * FROM players WHERE status = 'REGISTERED' OR tier_group = 0");
        if (pending.length > 0) {
            await db.run(`
                UPDATE players 
                SET tier_group = CASE WHEN tier_group = 0 THEN preferred_tier ELSE tier_group END,
                    status = 'ACTIVE',
                    checkpoint_games = ?
                WHERE status = 'REGISTERED' OR tier_group = 0
            `, [DEFAULT_START_EPOCH]);
        }
    }
}

async function updateAllPlayers() {
    await autoFallbackTiersIfNeeded();
    console.log(`[${new Date().toLocaleTimeString()}] Đang đồng bộ dữ liệu Riot API...`);
    const players = await db.all("SELECT * FROM players WHERE status IN ('ACTIVE', 'REGISTERED')");

    for (const player of players) {
        try {
            const latestRiotId = await getRiotIdByPuuid(player.puuid);
            const stats = await getTftRankByPuuid(player.puuid);

            const sinceEpoch = player.checkpoint_games > 1000000000 ? player.checkpoint_games : DEFAULT_START_EPOCH;
            const gamesInRound = await getGamesCountSince(player.puuid, sinceEpoch);

            await db.run(
                `UPDATE players 
                 SET riot_id = ?, current_rank = ?, current_lp = ?, total_points = ?, games_played = ?, checkpoint_games = ?, last_updated = CURRENT_TIMESTAMP 
                 WHERE id = ?`,
                [latestRiotId, stats.current_rank, stats.current_lp, stats.total_points, gamesInRound, sinceEpoch, player.id]
            );
        } catch (err) {
            console.error(`Lỗi cập nhật ${player.riot_id}:`, err.response?.status || err.message);
        }
        await sleep(400);
    }
}

// 1. Lấy danh sách người chơi
app.get('/api/players', async (req, res) => {
    await autoFallbackTiersIfNeeded();
    const players = await db.all(`
        SELECT *, games_played AS games_in_round 
        FROM players 
        ORDER BY 
            CASE status WHEN 'ACTIVE' THEN 1 WHEN 'REGISTERED' THEN 2 ELSE 3 END ASC,
            total_points DESC
    `);
    res.json({
        players,
        isRegistrationOpen: new Date() <= REGISTRATION_DEADLINE
    });
});

// 2. Đăng ký công khai
app.post('/api/register', async (req, res) => {
    if (new Date() > REGISTRATION_DEADLINE) {
        return res.status(400).json({ error: 'Cổng đăng ký đã đóng! Hãy liên hệ Admin SSC để được thêm thủ công.' });
    }

    const { riot_id, preferred_tier } = req.body;
    const prefTierNum = parseInt(preferred_tier);
    if (!riot_id || ![1, 2].includes(prefTierNum)) {
        return res.status(400).json({ error: 'Vui lòng nhập đầy đủ Riot ID và chọn bảng mong muốn!' });
    }

    try {
        const { puuid, formattedName } = await getPuuidByRiotId(riot_id);
        const existing = await db.get("SELECT * FROM players WHERE puuid = ?", [puuid]);
        if (existing) {
            return res.status(400).json({ error: `Tài khoản ${formattedName} đã có trong danh sách!` });
        }

        const stats = await getTftRankByPuuid(puuid);
        await db.run(
            `INSERT INTO players (riot_id, puuid, preferred_tier, tier_group, status, current_rank, current_lp, total_points, games_played, checkpoint_games)
             VALUES (?, ?, ?, 0, 'REGISTERED', ?, ?, ?, 0, ?)`,
            [formattedName, puuid, prefTierNum, stats.current_rank, stats.current_lp, stats.total_points, DEFAULT_START_EPOCH]
        );

        res.json({ message: `Đăng ký thành công ${formattedName}!` });
    } catch (err) {
        res.status(400).json({ error: 'Không tìm thấy Riot ID này hoặc sai định dạng (VD: TenBan#VN2)' });
    }
});

// 3. Xác thực Admin
app.post('/api/admin/login', (req, res) => {
    if (req.body.secret === process.env.ADMIN_SECRET) {
        res.json({ success: true });
    } else {
        res.status(403).json({ error: 'Mật khẩu Admin không chính xác!' });
    }
});

// 4. Admin thêm người chơi muộn (Tính trận từ 5h sáng 02/12 như mọi người)
app.post('/api/admin/add-late-player', async (req, res) => {
    const { secret, riot_id, tier_group } = req.body;
    if (secret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Không có quyền truy cập' });

    const tierNum = parseInt(tier_group);
    if (!riot_id || ![1, 2].includes(tierNum)) {
        return res.status(400).json({ error: 'Vui lòng nhập Riot ID và chọn bảng đấu!' });
    }

    try {
        const { puuid, formattedName } = await getPuuidByRiotId(riot_id);
        const existing = await db.get("SELECT * FROM players WHERE puuid = ?", [puuid]);
        if (existing) {
            return res.status(400).json({ error: `Tài khoản ${formattedName} đã có trong giải đấu!` });
        }

        // Lấy mốc thời gian chung của những người đang thi đấu (mặc định là 5h sáng 02/12/2026)
        const activeSample = await db.get("SELECT checkpoint_games FROM players WHERE status = 'ACTIVE' AND checkpoint_games > 1000000000 LIMIT 1");
        const startEpoch = activeSample ? activeSample.checkpoint_games : DEFAULT_START_EPOCH;

        const stats = await getTftRankByPuuid(puuid);
        const gamesInRound = await getGamesCountSince(puuid, startEpoch);

        await db.run(
            `INSERT INTO players (riot_id, puuid, preferred_tier, tier_group, status, current_rank, current_lp, total_points, games_played, checkpoint_games)
             VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?)`,
            [formattedName, puuid, tierNum, tierNum, stats.current_rank, stats.current_lp, stats.total_points, gamesInRound, startEpoch]
        );

        res.json({ message: `Đã thêm bổ sung ${formattedName} (Tính được ${gamesInRound} trận từ 5h sáng 02/12)!` });
    } catch (err) {
        res.status(400).json({ error: 'Không tìm thấy Riot ID này hoặc sai định dạng (VD: TenBan#VN2)' });
    }
});

// 5. Đặt lại mốc đếm trận về 5h sáng 02/12 cho toàn bộ tuyển thủ
app.post('/api/admin/reset-checkpoints', async (req, res) => {
    if (req.body.secret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Không có quyền truy cập' });
    await db.run("UPDATE players SET checkpoint_games = ?", [DEFAULT_START_EPOCH]);
    await updateAllPlayers();
    res.json({ message: 'Đã đồng bộ lại toàn bộ tuyển thủ theo mốc 05:00 sáng ngày 02/12/2026!' });
});

// 6. Admin duyệt/chỉnh sửa từng người chơi
app.post('/api/admin/edit-player', async (req, res) => {
    const { secret, id, tier_group, status } = req.body;
    if (secret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Không có quyền truy cập' });

    await db.run(
        "UPDATE players SET tier_group = ?, status = ? WHERE id = ?",
        [parseInt(tier_group), status, id]
    );
    res.json({ message: 'Đã cập nhật hồ sơ tuyển thủ!' });
});

// 7. Kích hoạt giải đấu
app.post('/api/admin/activate-all', async (req, res) => {
    if (req.body.secret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Không có quyền truy cập' });

    await db.run(`
        UPDATE players 
        SET tier_group = CASE WHEN tier_group = 0 THEN preferred_tier ELSE tier_group END,
            status = 'ACTIVE',
            checkpoint_games = ?
        WHERE status = 'REGISTERED'
    `, [DEFAULT_START_EPOCH]);
    await updateAllPlayers();
    res.json({ message: 'Đã kích hoạt giải đấu và đồng bộ số trận từ 5h sáng 02/12!' });
});

// 8. Xóa người chơi
app.delete('/api/admin/delete-player/:id', async (req, res) => {
    if (req.body.secret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Không có quyền truy cập' });
    await db.run("DELETE FROM players WHERE id = ?", [req.params.id]);
    res.json({ message: 'Đã xóa tuyển thủ khỏi danh sách.' });
});

// 9. Ép cập nhật dữ liệu Riot
app.post('/api/admin/force-update', async (req, res) => {
    if (req.body.secret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Không có quyền truy cập' });
    await updateAllPlayers();
    res.json({ message: 'Đã cập nhật xong dữ liệu, tên & số trận mới nhất từ Riot!' });
});

// 10. Chốt sổ thanh lọc cuối ngày
app.post('/api/admin/eliminate', async (req, res) => {
    const { secret, round_number, min_games, eliminate_count } = req.body;
    if (secret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Không có quyền truy cập' });

    await updateAllPlayers();
    const eliminatedList = [];

    for (const tier of [1, 2]) {
        const activeInTier = await db.all(
            "SELECT * FROM players WHERE status = 'ACTIVE' AND tier_group = ? ORDER BY total_points DESC",
            [tier]
        );

        let eliminatedCount = 0;

        for (const p of activeInTier) {
            if (p.games_played < min_games) {
                await db.run("UPDATE players SET status = 'ELIMINATED', eliminated_round = ? WHERE id = ?", [round_number, p.id]);
                eliminatedList.push(`${p.riot_id} (Bảng ${tier} - Thiếu trận: ${p.games_played}/${min_games})`);
                eliminatedCount++;
            }
        }

        const remaining = await db.all(
            "SELECT * FROM players WHERE status = 'ACTIVE' AND tier_group = ? ORDER BY total_points ASC",
            [tier]
        );

        const needMore = eliminate_count - eliminatedCount;
        for (let i = 0; i < needMore && i < remaining.length; i++) {
            const p = remaining[i];
            await db.run("UPDATE players SET status = 'ELIMINATED', eliminated_round = ? WHERE id = ?", [round_number, p.id]);
            eliminatedList.push(`${p.riot_id} (Bảng ${tier} - Hạng chót: ${p.current_rank} ${p.current_lp} LP)`);
        }
    }

    const nextCheckpointEpoch = Math.floor(Date.now() / 1000);
    await db.run("UPDATE players SET checkpoint_games = ?, games_played = 0 WHERE status = 'ACTIVE'", [nextCheckpointEpoch]);

    res.json({ message: `Hoàn tất chốt sổ Vòng ${round_number}`, eliminated: eliminatedList });
});

cron.schedule('*/15 * * * *', () => {
    updateAllPlayers();
});

initDB().then(database => {
    db = database;
    const PORT = process.env.PORT || 3000;
    app.listen(PORT, () => console.log(`SSC Set19 Bootcamp Server chạy tại: http://localhost:${PORT}`));
});

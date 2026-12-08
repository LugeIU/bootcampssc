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
const TOURNAMENT_START = new Date('2026-12-02T05:00:00+07:00');
const DEFAULT_START_EPOCH = Math.floor(TOURNAMENT_START.getTime() / 1000);

// Cấu hình số người tự động bị loại mỗi ngày lúc 23:59 cho từng bảng (từ 12/12 đến 25/12)
const ELIMINATE_PER_DAY = {
    1: 1, // Bảng 1: loại 1 người/ngày
    2: 1  // Bảng 2: loại 1 người/ngày (đổi thành 0 nếu muốn tắt loại tự động bảng 2)
};

// Lấy thông tin ngày/giờ hiện tại theo múi giờ Việt Nam (+07:00)
function getVietnamTimeInfo() {
    const vnNow = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Ho_Chi_Minh' }));
    const year = vnNow.getFullYear();
    const month = vnNow.getMonth() + 1; // 1 - 12
    const day = vnNow.getDate();        // 1 - 31
    const hour = vnNow.getHours();
    const minute = vnNow.getMinutes();
    const dateKey = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    return { vnNow, year, month, day, hour, minute, dateKey };
}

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
        await sleep(450);
    }
}

// Hàm tự động chốt sổ thanh lọc lúc 23:59 hằng ngày từ 12/12/2026 đến 25/12/2026
async function runAutoEliminationIfDue() {
    const { year, month, day, hour, minute, dateKey } = getVietnamTimeInfo();

    // Chỉ chạy trong khoảng ngày 12/12/2026 -> 25/12/2026 và từ 23:59 trở đi
    if (year !== 2026 || month !== 12 || day < 12 || day > 25) return;
    if (hour < 23 || (hour === 23 && minute < 59)) return;

    // Kiểm tra xem ngày hôm nay đã chạy chốt sổ tự động chưa để tránh loại trùng
    const alreadyRan = await db.get("SELECT * FROM auto_elim_logs WHERE date_key = ?", [dateKey]);
    if (alreadyRan) return;

    // Đánh dấu đã khóa sổ ngày hôm nay ngay lập tức
    await db.run("INSERT INTO auto_elim_logs (date_key) VALUES (?)", [dateKey]);

    const roundNum = day - 11; // Ngày 12/12 = Vòng 1, ..., Ngày 25/12 = Vòng 14
    console.log(`[AUTO ELIMINATION] Bắt đầu chốt sổ tự động ngày ${dateKey} (Vòng ${roundNum})...`);

    await updateAllPlayers();

    for (const tier of [1, 2]) {
        const countToElim = ELIMINATE_PER_DAY[tier] || 0;
        if (countToElim <= 0) continue;

        const activeInTier = await db.all(
            "SELECT * FROM players WHERE status = 'ACTIVE' AND tier_group = ? ORDER BY total_points ASC",
            [tier]
        );

        if (activeInTier.length <= 1) continue;

        const limit = Math.min(countToElim, activeInTier.length - 1);
        for (let i = 0; i < limit; i++) {
            const p = activeInTier[i];
            await db.run(
                "UPDATE players SET status = 'ELIMINATED', eliminated_round = ? WHERE id = ?",
                [roundNum, p.id]
            );
            console.log(`[AUTO ELIMINATION] Bảng ${tier} - Đã loại: ${p.riot_id} (${p.current_rank} ${p.current_lp} LP)`);
        }
    }
}

// 1. Lấy danh sách người chơi
app.get('/api/players', async (req, res) => {
    await autoFallbackTiersIfNeeded();
    await runAutoEliminationIfDue();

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

// 4. Admin thêm người chơi muộn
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

        const stats = await getTftRankByPuuid(puuid);
        const gamesInRound = await getGamesCountSince(puuid, DEFAULT_START_EPOCH);

        await db.run(
            `INSERT INTO players (riot_id, puuid, preferred_tier, tier_group, status, current_rank, current_lp, total_points, games_played, checkpoint_games)
             VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?)`,
            [formattedName, puuid, tierNum, tierNum, stats.current_rank, stats.current_lp, stats.total_points, gamesInRound, DEFAULT_START_EPOCH]
        );

        res.json({ message: `Đã thêm bổ sung ${formattedName} (Tính được ${gamesInRound} trận từ 5h sáng 02/12)!` });
    } catch (err) {
        res.status(400).json({ error: 'Không tìm thấy Riot ID này hoặc sai định dạng (VD: TenBan#VN2)' });
    }
});

// 5. Đặt lại mốc đếm trận về 5h sáng 02/12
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

// 10. Chốt sổ thanh lọc thủ công (dự phòng khi cần điều chỉnh tay)
app.post('/api/admin/eliminate', async (req, res) => {
    const { secret, target_tier, round_number, eliminate_count } = req.body;
    if (secret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Không có quyền truy cập' });

    const tierNum = parseInt(target_tier);
    const roundNum = parseInt(round_number);
    const countNum = parseInt(eliminate_count);

    if (![1, 2].includes(tierNum) || isNaN(roundNum) || isNaN(countNum) || countNum < 1) {
        return res.status(400).json({ error: 'Vui lòng chọn bảng, nhập số ngày/vòng và số người loại hợp lệ!' });
    }

    await updateAllPlayers();
    const eliminatedList = [];

    const activeInTier = await db.all(
        "SELECT * FROM players WHERE status = 'ACTIVE' AND tier_group = ? ORDER BY total_points ASC",
        [tierNum]
    );

    if (activeInTier.length <= 1) {
        return res.status(400).json({ error: 'Bảng này chỉ còn 1 người hoặc không còn ai đang thi đấu!' });
    }

    const limit = Math.min(countNum, activeInTier.length - 1);
    for (let i = 0; i < limit; i++) {
        const p = activeInTier[i];
        await db.run("UPDATE players SET status = 'ELIMINATED', eliminated_round = ? WHERE id = ?", [roundNum, p.id]);
        eliminatedList.push(`${p.riot_id} (${p.current_rank} - ${p.current_lp} LP)`);
    }

    res.json({ message: `Hoàn tất chốt sổ Vòng ${roundNum}`, eliminated: eliminatedList });
});

// Quét đồng bộ dữ liệu mỗi 15 phút
cron.schedule('*/15 * * * *', async () => {
    await updateAllPlayers();
    await runAutoEliminationIfDue();
});

// Lịch chạy tự động chốt sổ đúng 23:59 hằng ngày từ 12/12 đến 25/12 theo giờ Việt Nam
cron.schedule('59 23 12-25 12 *', async () => {
    await runAutoEliminationIfDue();
}, {
    timezone: 'Asia/Ho_Chi_Minh'
});

initDB().then(async (database) => {
    db = database;
    // Tạo bảng lưu nhật ký các ngày đã tự động chốt sổ để tránh chạy trùng
    await db.exec(`
        CREATE TABLE IF NOT EXISTS auto_elim_logs (
            date_key TEXT PRIMARY KEY,
            executed_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
    `);
    const PORT = process.env.PORT || 3000;
    app.listen(PORT, () => console.log(`SSC Set19 Bootcamp Server chạy tại: http://localhost:${PORT}`));
});

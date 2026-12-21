import { UsageDisplay } from '../hooks/useUsage';
import { displayResetText } from '../utils/englishQuotaText';
import './UsageCard.css';

interface UsageCardProps {
    usage: UsageDisplay | null;
    loading: boolean;
    error: string | null;
    onRefresh: () => void;
}

const IST_TIME = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
});
const IST_DAY = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
});

/** Exact reset time in IST, e.g. "07:42 IST" today or "Oct 18 13:14 IST" on other days. */
function formatResetIst(resetAt?: number): string {
    if (!resetAt || resetAt <= 0) return '';
    const date = new Date(resetAt * 1000);
    const sameDay = IST_DAY.format(date) === IST_DAY.format(new Date());
    return sameDay
        ? `${IST_TIME.format(date)} IST`
        : `${IST_DAY.format(date)} ${IST_TIME.format(date)} IST`;
}


export function UsageCard({ usage, loading, error, onRefresh }: UsageCardProps) {
    if (loading && !usage) {
        return (
            <div className="usage-inline loading">
                <div className="spinner-small" />
                <span>Loading usage...</span>
            </div>
        );
    }

    if (error) {
        return (
            <div className="usage-inline error">
                <span className="error-text">{error}</span>
                <button className="btn btn-ghost btn-sm" onClick={onRefresh}>
                    Retry
                </button>
            </div>
        );
    }

    if (!usage) {
        return null;
    }

    const isFree = usage.plan_type === 'free';

    return (
        <div className="usage-meters">
            {(isFree || (usage.plan_type || '').toLowerCase() === 'unknown') && (
                <div
                    className="usage-plan-warning"
                    style={{ color: '#f59e0b', fontSize: '0.85em', marginBottom: 4 }}
                    title="Free or unknown plans cannot run the paid Codex models (for example gpt-6.1-sol). Automatic switching skips this account unless 'allow switching to free accounts' is on."
                >
                    Not on a paid plan: paid Codex models unavailable, skipped by auto-switch
                </div>
            )}
            {/* 5h quota / free limit */}
            <div className="usage-row">
                <span className="usage-label">{isFree ? 'Limit' : '5h Quota'}</span>
                <span className="usage-reset">{formatResetIst(usage.five_hour_reset_at) || displayResetText(usage.five_hour_reset)}</span>
                <span className="usage-percent">{usage.five_hour_left}%</span>
            </div>
            <div className="meter-bar">
                <div
                    className={`meter-fill ${getColorClass(usage.five_hour_left)}`}
                    style={{ width: `${usage.five_hour_left}%` }}
                />
            </div>

            {/* Weekly quota — PRO accounts */}
            {!isFree && (
                <>
                    <div className="usage-row">
                        <span className="usage-label">Weekly Quota</span>
                        <span className="usage-reset">{formatResetIst(usage.weekly_reset_at) || displayResetText(usage.weekly_reset)}</span>
                        <span className="usage-percent">{usage.weekly_left}%</span>
                    </div>
                    <div className="meter-bar">
                        <div
                            className={`meter-fill ${getColorClass(usage.weekly_left)}`}
                            style={{ width: `${usage.weekly_left}%` }}
                        />
                    </div>
                </>
            )}

            {usage.luna_reserve?.allowed && !usage.luna_reserve.limit_reached && (
                <>
                    <div className="usage-row">
                        <span className="usage-label">Luna Reserve</span>
                        <span className="usage-reset">{usage.luna_reserve.reset_at ? new Date(usage.luna_reserve.reset_at * 1000).toLocaleString() : ''}</span>
                        <span className="usage-percent">{Math.max(0, 100 - usage.luna_reserve.used_percent)}%</span>
                    </div>
                    <div className="meter-bar">
                        <div
                            className={`meter-fill ${getColorClass(100 - usage.luna_reserve.used_percent)}`}
                            style={{ width: `${Math.max(0, 100 - usage.luna_reserve.used_percent)}%` }}
                        />
                    </div>
                </>
            )}

            {/* Credits */}
            {usage.has_credits && usage.credits_balance !== null && (
                <div className="usage-credits">
                    <span className="credits-label">💰 Credits</span>
                    <span className="credits-value">${usage.credits_balance.toFixed(2)}</span>
                </div>
            )}
        </div>
    );
}

function getColorClass(percent: number): string {
    if (percent > 50) return 'green';
    if (percent > 20) return 'orange';
    return 'red';
}

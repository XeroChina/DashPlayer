import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FolderOpen, Loader2, RefreshCw, Save } from 'lucide-react';
import toast from 'react-hot-toast';
import { Button } from '@/fronted/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/fronted/components/ui/select';
import { settingsApi } from '@/fronted/features/settings/settingsApi';
import type { FfmpegSettingDetailVO, FfmpegSourceMode } from '@/common/contracts/ffmpeg-setting-vo';

/**
 * 展示错误信息为可读文本。
 */
const formatError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * FFmpeg 引擎设置卡片：自动检测系统 ffmpeg 或手动指定路径，并展示当前生效路径与版本。
 *
 * 应用不再内置 ffmpeg，未检测到可用版本时展示安装指令与官方下载入口。
 */
const FfmpegCard: React.FC = () => {
    const { t } = useTranslation('settings', { keyPrefix: 'resources.ffmpeg' });
    const [detail, setDetail] = useState<FfmpegSettingDetailVO | null>(null);
    const [mode, setMode] = useState<FfmpegSourceMode>('auto');
    const [path, setPath] = useState('');
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);

    /** 用后端返回的详情同步本地表单状态。 */
    const applyDetail = useCallback((next: FfmpegSettingDetailVO) => {
        setDetail(next);
        setMode(next.mode);
        setPath(next.path);
    }, []);

    const loadDetail = useCallback(async () => {
        try {
            applyDetail(await settingsApi.getFfmpeg());
        } catch (error) {
            toast.error(formatError(error));
        } finally {
            setLoading(false);
        }
    }, [applyDetail]);

    useEffect(() => {
        void loadDetail();
    }, [loadDetail]);

    /** 重新检测系统 ffmpeg 并刷新详情。 */
    const handleDetect = async () => {
        setBusy(true);
        try {
            applyDetail(await settingsApi.detectFfmpeg());
        } catch (error) {
            toast.error(formatError(error));
        } finally {
            setBusy(false);
        }
    };

    /** 弹出文件框选择 ffmpeg 可执行文件，仅更新本地路径，保存后生效。 */
    const handlePick = async () => {
        try {
            const selected = await settingsApi.selectFfmpegFile();
            if (selected) {
                setPath(selected);
            }
        } catch (error) {
            toast.error(formatError(error));
        }
    };

    /** 保存当前选择的来源模式与路径。 */
    const handleSave = async () => {
        setBusy(true);
        try {
            applyDetail(await settingsApi.saveFfmpeg({ mode, path }));
            toast.success(t('saved'));
        } catch (error) {
            toast.error(formatError(error));
        } finally {
            setBusy(false);
        }
    };

    if (loading && !detail) {
        return (
            <div className="space-y-2 text-sm">
                <h3 className="ui-body font-medium">{t('title')}</h3>
                <span className="inline-flex items-center gap-2 text-muted-foreground">
                    <Loader2 className="size-4 animate-spin" />
                    {t('checking')}
                </span>
            </div>
        );
    }

    return (
        <div className="space-y-3 text-sm">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <h3 className="ui-body font-medium">{t('title')}</h3>
                {detail && (
                    <span className="text-xs text-muted-foreground">
                        {detail.effective
                            ? t('current', {
                                source: t(`source.${detail.effective.source}`),
                                version: detail.effective.version ?? '-',
                            })
                            : t('notConfigured')}
                    </span>
                )}
            </div>
            <p className="ui-caption">
                {t('description', { minVersion: detail?.minimumVersion ?? '' })}
            </p>
            {detail && (
                <>
                    <div className="flex flex-wrap items-center gap-2">
                        <Select
                            value={mode}
                            onValueChange={(value) => setMode(value as FfmpegSourceMode)}
                            disabled={busy}
                        >
                            <SelectTrigger className="w-44">
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                <SelectItem value="auto">{t('mode.auto')}</SelectItem>
                                <SelectItem value="custom">{t('mode.custom')}</SelectItem>
                            </SelectContent>
                        </Select>
                        {mode === 'custom' && (
                            <>
                                <code
                                    className="min-w-0 flex-1 truncate rounded-md bg-foreground/5 px-2 py-1 text-xs"
                                    title={path}
                                >
                                    {path || t('pathPlaceholder')}
                                </code>
                                <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    disabled={busy}
                                    onClick={() => void handlePick()}
                                >
                                    <FolderOpen className="mr-1.5 h-3.5 w-3.5" />
                                    {t('choose')}
                                </Button>
                            </>
                        )}
                        <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            onClick={() => void handleDetect()}
                        >
                            <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
                            {t('detect')}
                        </Button>
                        <Button
                            type="button"
                            size="sm"
                            disabled={busy || (mode === 'custom' && path.trim().length === 0)}
                            onClick={() => void handleSave()}
                        >
                            {busy ? (
                                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                            ) : (
                                <Save className="mr-1.5 h-3.5 w-3.5" />
                            )}
                            {t('save')}
                        </Button>
                    </div>
                    {detail.effectiveError && (
                        <div className="space-y-2">
                            <p className="text-xs text-destructive">{detail.effectiveError}</p>
                            <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                onClick={() => void settingsApi.openUrl(detail.downloadUrl)}
                            >
                                {t('download')}
                            </Button>
                        </div>
                    )}
                    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs text-muted-foreground">
                        <dt>{t('effectivePath')}</dt>
                        <dd className="truncate" title={detail.effective?.ffmpegPath ?? ''}>
                            {detail.effective?.ffmpegPath ?? '-'}
                        </dd>
                        {detail.detected && (
                            <>
                                <dt>{t('detectedPath')}</dt>
                                <dd className="truncate" title={detail.detected.path}>
                                    {detail.detected.path}
                                    {' · '}
                                    {detail.detected.ok
                                        ? detail.detected.version ?? ''
                                        : detail.detected.error ?? ''}
                                </dd>
                            </>
                        )}
                    </dl>
                </>
            )}
        </div>
    );
};

export default FfmpegCard;

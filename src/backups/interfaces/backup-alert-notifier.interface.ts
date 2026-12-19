export const BACKUP_ALERT_NOTIFIER = 'BACKUP_ALERT_NOTIFIER';

export interface IBackupAlertNotifier {
  emitSystemAlert(title: string, message: string): Promise<void>;
}

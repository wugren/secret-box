import { useLocale } from '../i18n/LocaleProvider';
import { Icon } from './Icons';

const PROJECT_REPO_URL = 'https://github.com/wugren/secret-box';

export function RepoLink() {
  const { t } = useLocale();
  const label = t('在 GitHub 上查看项目');
  return (
    <a
      className="repo-link"
      href={PROJECT_REPO_URL}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={label}
      title={label}
    >
      <Icon name="github" />
    </a>
  );
}

import type { ReactNode } from 'react'
import { t } from '../../i18n/index.ts'

interface PageHeaderProps {
  title: string
  backLabel?: string
  onBack: () => void
  children?: ReactNode
}

export function PageHeader({ title, backLabel = t('shell.nav.home'), onBack, children }: PageHeaderProps) {
  return <header className="page-header">
    <button className="page-header__back" type="button" onClick={onBack}>
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="m15 5-7 7 7 7" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      {backLabel}
    </button>
    <h1 title={title}>{title}</h1>
    {children && <div className="page-header__actions">{children}</div>}
  </header>
}

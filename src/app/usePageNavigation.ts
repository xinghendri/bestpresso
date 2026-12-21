import { useEffect, useLayoutEffect, useState } from 'react'

export type NavigationMode = 'push' | 'replace' | 'back'

// URLSearchParams may re-encode an existing gateway address or reorder keys.
function routeKey(url: URL) {
  const params = new URLSearchParams(url.search)
  if (params.get('page') === 'home') params.delete('page')
  params.sort()
  return url.origin + url.pathname + '?' + params.toString() + url.hash
}

// Only traverse an entry we created for this exact parent. A bookmark or
// external link must stay in the app even when the browser has no parent.
export function usePageNavigation() {
  const [location, setLocation] = useState(() => ({ url: window.location.href, index: window.history.state?.navIndex ?? 0, direction: 0 }))
  useEffect(() => {
    const pop = () => {
      const index = window.history.state?.navIndex ?? 0
      const url = window.location.href
      setLocation(previous => ({ url, index, direction: Math.sign(index - previous.index) }))
    }
    window.addEventListener('popstate', pop)
    return () => window.removeEventListener('popstate', pop)
  }, [])

  useLayoutEffect(() => {
    if (!location.direction || document.documentElement.dataset.animations === 'off' || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    // Animate only the incoming content. Header controls remain stationary.
    const animations = Array.from(document.querySelectorAll('[data-page-body]'), element =>
      element.animate?.([{ opacity: .45, transform: `translateX(${location.direction * 16}px)` }, { opacity: 1, transform: 'none' }],
        { duration: 180, easing: 'ease-out' }))
    return () => animations.forEach(animation => animation?.cancel())
  }, [location])

  return (url: URL, mode: NavigationMode) => {
    const history = window.history
    if (mode === 'back' && history.state?.navParent === routeKey(url)) {
      history.back()
      return
    }
    const push = mode === 'push'
    const index = (history.state?.navIndex ?? 0) + (push ? 1 : 0)
    const navParent = push ? routeKey(new URL(window.location.href)) : mode === 'replace' ? history.state?.navParent : undefined
    history[push ? 'pushState' : 'replaceState']({ page: url.searchParams.get('page') ?? 'home', navParent, navIndex: index }, '', url)
    setLocation({ url: url.href, index, direction: push ? 1 : mode === 'back' ? -1 : 0 })
  }
}

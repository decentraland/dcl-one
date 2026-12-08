import {
  createContext,
  useContext,
  type AnchorHTMLAttributes,
  type ComponentType,
  type FormHTMLAttributes,
  type ReactNode,
  type Ref
} from 'react'

export type BlogLinkProps = AnchorHTMLAttributes<HTMLAnchorElement> & {
  href: string
  prefetch?: 'intent'
  preventScrollReset?: boolean
}

export type BlogFormProps = Omit<
  FormHTMLAttributes<HTMLFormElement>,
  'action' | 'method' | 'encType'
> & {
  action: string
  method: 'get'
  ref?: Ref<HTMLFormElement>
}

export type BlogRouting = {
  Link: ComponentType<BlogLinkProps>
  Form: ComponentType<BlogFormProps>
}

function PlainLink({ preventScrollReset, prefetch, ...props }: BlogLinkProps) {
  void preventScrollReset
  void prefetch
  return <a {...props} />
}
const PlainForm = (props: BlogFormProps) => <form {...props} />

const RoutingContext = createContext<BlogRouting>({ Link: PlainLink, Form: PlainForm })

export function BlogRoutingProvider({
  routing,
  children
}: {
  routing: BlogRouting
  children: ReactNode
}) {
  return <RoutingContext.Provider value={routing}>{children}</RoutingContext.Provider>
}

export function BlogLink(props: BlogLinkProps) {
  const { Link } = useContext(RoutingContext)
  return <Link {...props} />
}

export function BlogArticleLink(props: BlogLinkProps) {
  return <BlogLink {...props} data-blog-card="" />
}

export function BlogForm(props: BlogFormProps) {
  const { Form } = useContext(RoutingContext)
  return <Form {...props} />
}

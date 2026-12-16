export type LayoutTema = 'padrao' | 'tecnologico' | 'governo' | 'receita'

export const LAYOUT_TEMAS: { id: LayoutTema; label: string; descricao: string; cores: string[] }[] = [
  { id: 'padrao', label: 'Padrão', descricao: 'Visual atual do sistema.', cores: ['#ffffff', '#1e3a5f', '#2563eb'] },
  { id: 'tecnologico', label: 'Tecnológico', descricao: 'Menu escuro, acentos ciano, cantos arredondados.', cores: ['#0b1220', '#06b6d4', '#8b5cf6'] },
  { id: 'governo', label: 'Governo', descricao: 'Azul institucional, faixa verde/amarela, leitura limpa.', cores: ['#1351b4', '#168821', '#ffcd07'] },
  { id: 'receita', label: 'Receita', descricao: 'Sistema fiscal clássico: denso, cinza, cantos retos.', cores: ['#0c326f', '#e6e6e6', '#555555'] },
]

export const LAYOUT_TEMA_KEY = 'sigweb_layout_tema'
export const LAYOUT_TEMA_EVENT = 'sigweb-layout-tema-change'

export function lerLayoutTema(): LayoutTema {
  if (!import.meta.env.DEV) return 'padrao'
  const salvo = localStorage.getItem(LAYOUT_TEMA_KEY)
  return LAYOUT_TEMAS.some(t => t.id === salvo) ? salvo as LayoutTema : 'padrao'
}

import { stripMarkdown } from './strip-markdown';

describe('stripMarkdown', () => {
  it('removes ** emphasis markers but keeps the text', () => {
    expect(stripMarkdown('A **Kecskeméti TE** nyert.')).toBe('A Kecskeméti TE nyert.');
  });

  it('removes __ emphasis markers', () => {
    expect(stripMarkdown('Ez __fontos__ dolog.')).toBe('Ez fontos dolog.');
  });

  it('removes leading # heading marks on every line', () => {
    expect(stripMarkdown('# Cím\nszöveg\n### Alcím')).toBe('Cím\nszöveg\nAlcím');
  });

  it('keeps line breaks and "– " list lines untouched', () => {
    const text = 'Szektorok:\n– A szektor\n– B szektor';
    expect(stripMarkdown(text)).toBe(text);
  });

  it('does not touch a # in the middle of a line or lone asterisks', () => {
    expect(stripMarkdown('Szektor #3, 2 * 3')).toBe('Szektor #3, 2 * 3');
  });

  it('handles several markers in one text', () => {
    expect(stripMarkdown('**A** és **B**')).toBe('A és B');
  });
});

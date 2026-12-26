/**
 * CharacterReveal - the headline drops in letter by letter.
 *
 * The animation is CSS, so the headline shows with the first paint. Driven by a script it
 * stayed invisible for as long as the scripts took to load.
 */
export function CharacterReveal({ text }: { text: string }) {
  const words = text.split(" ");

  return (
    <>
      <span className="sr-only">{text}</span>
      <div className="flex flex-wrap justify-center" style={{ perspective: 1000 }} aria-hidden="true">
        {words.map((word, wordIndex) => {
          const lettersBefore = words.slice(0, wordIndex).join("").length;
          return (
            <span key={wordIndex} className="inline-flex">
              {word.split("").map((letter, index) => (
                <span
                  key={index}
                  className="animate-letter-drop inline-block origin-top"
                  style={{ animationDelay: `${(lettersBefore + index) * 40}ms` }}
                >
                  {letter}
                </span>
              ))}
              {/* Space between words */}
              {wordIndex < words.length - 1 && <span className="inline-block w-[0.3em]" />}
            </span>
          );
        })}
      </div>
    </>
  );
}

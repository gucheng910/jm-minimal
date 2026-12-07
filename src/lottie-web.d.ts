/** lottie-web 的最小类型声明（@types/lottie-web 在镜像站上缺失，本项目只用到这一面） */
declare module "lottie-web" {
  const lottie: {
    loadAnimation: (params: {
      container: HTMLElement;
      renderer?: string;
      loop?: boolean;
      autoplay?: boolean;
      animationData?: unknown;
    }) => { destroy: () => void };
  };
  export default lottie;
}

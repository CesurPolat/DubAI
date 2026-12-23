import { TranslatePipe } from '@ngx-translate/core';
import { Component, EventEmitter, Output } from '@angular/core';

@Component({
  selector: 'app-welcome',
  imports: [TranslatePipe],
  templateUrl: './welcome.component.html',
  styleUrl: './welcome.component.css'
})
export class WelcomeComponent {

  @Output() startInstallation = new EventEmitter<void>();

  onStartInstallation() {
    this.startInstallation.emit();
  }

}
